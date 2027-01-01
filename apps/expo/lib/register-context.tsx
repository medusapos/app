import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform } from 'react-native';
import type { RxCollection } from 'rxdb';
import type { AnyCommandEnvelope } from '@tallyui/core';
import {
  bindRegister, createHttpCommandTransport, getBoundRegisterId, observeRegister$, unbindRegister, useRegisterOutbox, useRegisterSession, type CommandTransport, type PosOrder,
  watchFresh, type UseRegisterOutboxResult, type useSale,
} from '@tallyui/pos';
import { version as appVersion } from '../package.json';
import { loadApprovers, VARIANCE_THRESHOLD_MINOR } from './approval';
import { loadCashierNames } from './cashiers';
import { useCloseReminder } from './close-reminder';
import { storeConfig } from './config';
import { demoRegisterFor, isDemoAccount } from './demo';
import { draftsCollection, refundsCollection, registerCollections, type RegisterCollections } from './order-store';
import { refusedForPosAccess } from './pos-access';
import { authHeaders, createPosConnector } from './pos-connector';
import { refusedRegisterUpdates, type RefusedRegisterRow } from './refused-register-updates';
import { closeErrorText } from './register-error-text';
import { defaultStorage } from './session';
import { useSession } from './session-context';
import { loadCachedPricing } from './store-settings';
import { orderStoreOpenFailed$ } from './storage-health';
import { useTillName } from './till-name';

/**
 * The registers this till can bind to (ADR 0017): no server supplies a list yet (TallyUI registers c2), so every
 * backend offers this one default register. A server list replaces this constant later.
 */
export const DEFAULT_REGISTERS = [{ id: 'register-1', name: 'Register 1' }];

/** Platform name for register v2 opens when the till has no name in Settings (ADR-078). */
export function getDeviceName(os: typeof Platform.OS = Platform.OS): string {
  switch (os) {
    case 'web': return 'Web till';
    case 'ios': return 'iOS till';
    case 'android': return 'Android till';
    default: return 'Desktop till';
  }
}

export type RegisterContextValue = {
  /** The one `useRegisterSession` for the signed-in backend: the sale screen and Job B's count screen share it. */
  register: ReturnType<typeof useRegisterSession>;
  /** While the current store's register state is unknown, the Sale screen holds its controls. */
  registerPending: boolean;
  /** The one register outbox for the signed-in backend, including pending till updates. */
  registerOutbox: UseRegisterOutboxResult;
  refusedUpdates?: RefusedRegisterRow[];
  /** The signed-in backend's command transport, with the session's current token: Refund sends through it (ADR 0026). */
  commandTransport: () => CommandTransport<AnyCommandEnvelope>;
  /** The TallyUI register (drawer) this till is bound to, read from its `register` document: `null` when unbound,
   *  `undefined` until the store is open and read. Not `registerId`, which is this till's own device id. */
  boundRegisterId: string | null | undefined;
  registerName: string | null;
  registers: typeof DEFAULT_REGISTERS;
  bind(id: string): Promise<void>;
  /** Clear this store's binding so the till shows the register picker again. */
  unbind(): Promise<void>;
  /** The sale screen reports its tender here: counting and closing refuse while a sale is at tender. */
  setTenderInProgress(inProgress: boolean): void;
  /** The sale screen registers its live sale's `registerView` here (TallyUI 5.0.0 S3), so its taken legs count in their
   *  session's expected cash and Z; returns the clean-up, which clears only this registration. */
  setLiveSale(view: LiveSaleView): () => void;
  /** The app's closes (ADR 0018), kept here so they outlive the cart view that started them (a phone's, #89 review). */
  close: CloseFlow;
};

export type CloseFlow = {
  /** `closeSession` through the app: its closure's sheet then shows. `fromCount`: the count's own close, whose failure
   *  is kept in `error` (the Finish closing card shows only its own run's error). */
  run(input: Parameters<CloseSession>[0], fromCount: boolean): ReturnType<CloseSession>;
  /** The closure whose ClosureSheet shows, until `dismiss`. */
  shown: string | null;
  dismiss(): void;
  /** Why the count's own close last failed, shown above the Finish closing card; cleared by the next close. */
  error: string;
};
type CloseSession = ReturnType<typeof useRegisterSession>['actions']['closeSession'];
type LiveSaleView = () => ReturnType<ReturnType<typeof useSale>['registerView']>;

type Bound = { collections: RegisterCollections; storeKey: string; id: string | null; name: string | null };

const RegisterContext = createContext<RegisterContextValue | null>(null);

export function isRegisterPending(input: { bindingRead: boolean; sessionLoading: boolean; storeOpenFailed: boolean }): boolean {
  return !input.storeOpenFailed && (!input.bindingRead || input.sessionLoading);
}

/** Under OutboxProvider, over its open order store, whose database holds the register collections. */
export function RegisterProvider({ orders, deviceId, demo = storeConfig.demo, children }: {
  orders: RxCollection<PosOrder> | null; deviceId: string; demo?: boolean; children: ReactNode;
}) {
  const { session, reportNoPosAccess } = useSession();
  // The demo (D0): every visitor is the same demo cashier, so each till offers only its own register. Gated on the
  // demo account too, as the demo banner is: e2e runs in demo mode with ordinary accounts and keeps Register 1.
  const demoRegister = isDemoAccount(session?.email ?? '', demo) ? demoRegisterFor(deviceId) : null;
  const registers = demoRegister ? [demoRegister] : DEFAULT_REGISTERS;
  const storeKey = session?.baseUrl ?? '';
  const tokenRef = useRef(session?.token);
  tokenRef.current = session?.token;
  const collections = useMemo(() => orders ? registerCollections(orders) : null, [orders]);
  const commandTransport = () => createHttpCommandTransport({ baseUrl: storeKey, getHeaders: () => authHeaders(tokenRef.current ?? '') });
  const registerOutbox = useRegisterOutbox({
    commands: collections && (session?.capabilities?.register ?? 0) >= 1 ? collections.commands : null,
    sessions: collections?.sessions ?? null,
    transport: commandTransport,
    deviceId,
  });
  // The outbox stops after repeated 401s and sends nothing by itself, so each token gets one flush once it stopped. It
  // waits while a request is on its way: that one may still carry the old token, and a flush would only join it.
  const { authRequired, sending } = registerOutbox.state;
  const flushedToken = useRef<string>(undefined);
  useEffect(() => {
    if (!authRequired || sending || !session?.token || flushedToken.current === session.token) return;
    flushedToken.current = session.token;
    registerOutbox.flush().catch(() => {});
  }, [authRequired, sending, session?.token]);
  const [bound, setBound] = useState<Bound | null>(null);
  const [storeOpenFailed, setStoreOpenFailed] = useState(false);
  useEffect(() => {
    const subscription = orderStoreOpenFailed$.subscribe((failure) => setStoreOpenFailed(failure !== null));
    return () => subscription.unsubscribe();
  }, []);
  const noPosAccess = refusedForPosAccess(registerOutbox.state);
  useEffect(() => { if (noPosAccess) reportNoPosAccess(); }, [noPosAccess, reportNoPosAccess]);
  useEffect(() => {
    if (!collections) return;
    const subscription = observeRegister$(collections.sessions).subscribe((document) => setBound({
      collections, storeKey, id: getBoundRegisterId(document, storeKey), name: document?.stores[storeKey]?.register_name ?? null,
    }));
    return () => subscription.unsubscribe();
  }, [collections, storeKey]);
  const read = bound?.collections === collections && bound?.storeKey === storeKey ? bound : null;
  // A demo till bound elsewhere (unbound, or a returning visitor's Register 1) reads as not read yet until it is
  // bound to its own, so it never shows the picker or loads another till's session. It binds itself once per binding it
  // leaves, so a failed bind doesn't loop and an unbind (the conflict card's Choose another register) binds it again.
  const current = demoRegister && read?.id !== demoRegister.id ? null : read;
  const registerId = current?.id;
  const [refusals, setRefusals] = useState<{ collections: RegisterCollections; registerId: string; rows: RefusedRegisterRow[] }>();
  useEffect(() => {
    if (!collections || !registerId) return;
    const subscription = watchFresh(collections.commands, { selector: { registerId, syncStatus: 'rejected' }, sort: [{ seq: 'asc' }] })
      .subscribe((commands) => setRefusals({ collections, registerId, rows: refusedRegisterUpdates(commands, registerId) }));
    return () => subscription.unsubscribe();
  }, [collections, registerId]);
  const demoBound = useRef('');
  useEffect(() => {
    const leaving = `${storeKey}\n${read?.id}`;
    if (!demoRegister || !collections || !read || read.id === demoRegister.id || demoBound.current === leaving) return;
    demoBound.current = leaving;
    bindRegister(collections.sessions, storeKey, demoRegister).catch((error: unknown) => console.warn('Could not bind the demo register:', error));
  }, [demoRegister?.id, collections, read, storeKey]);
  const [tenderInProgress, setTenderInProgress] = useState(false);
  const { tillName } = useTillName(defaultStorage(), storeKey);
  const { closeAt } = useCloseReminder(defaultStorage(), storeKey);
  // The mounted sale screen's registerView, read when the figures are derived. Not cleared on a change of store: each
  // leg carries its own sessionId, and a session counts only its own.
  const liveSale = useRef<LiveSaleView | null>(null);
  const setLiveSale = useCallback((view: LiveSaleView) => {
    liveSale.current = view;
    return () => { if (liveSale.current === view) liveSale.current = null; };
  }, []);
  // The name this store's cashier signed in with on this till, else the id (their email).
  const cashierName = (id: string) => loadCashierNames(defaultStorage(), storeKey)[id]?.trim() || id;
  const register = useRegisterSession({
    // At render, the till's cached pricing currency stands in for the session currency; without cached pricing, nothing is filtered.
    currency: session?.baseUrl ? loadCachedPricing(defaultStorage(), session.baseUrl)?.currency : undefined,
    sessions: collections?.sessions ?? null, movements: collections?.movements ?? null, closures: collections?.closures ?? null,
    commands: collections?.commands ?? null, capabilities: session?.capabilities,
    deviceName: tillName ?? getDeviceName(),
    // Asked at every Open, with the token as it is then: TallyUI compares this device's clock with the store's.
    readStoreClock: async () => {
      if (!storeKey) return undefined;
      const connector = createPosConnector();
      return connector.storeClock?.({ connectorId: connector.id, baseUrl: storeKey, headers: authHeaders(tokenRef.current ?? '') });
    },
    expectedCloseTime: closeAt ?? undefined,
    orders, drafts: draftsCollection(orders) ?? null,
    liveSale: () => liveSale.current?.() ?? { takenLegs: [], saving: false },
    // ADR 0026 "Expected per tender": applied refunds leave expected cash, the strip's cash refunds and the closure.
    refunds: refundsCollection(orders) ?? null,
    register: collections?.sessions ?? null,
    storeKey, registerId: current?.id ?? null, enabled: !!collections,
    // The name goes onto the stored closure and into this till's logs; commands to the store carry ids only.
    actor: { id: session?.email ?? '', name: session?.name?.trim() || cashierName(session?.email ?? '') },
    timezone: 'device', softwareVersion: appVersion, tenderInProgress,
    // Part B (ADR 0018): a close over the threshold needs an approver; blind counting stays off.
    varianceThreshold: VARIANCE_THRESHOLD_MINOR,
    // Cashier ids are their emails, resolved through the names kept at sign-in; an approver's id (a Medusa user id)
    // resolves through the names kept at approval, which a close resumed after a restart needs. Read at call time, so
    // an approval just made is found.
    labels: { registerName: current?.name ?? undefined, resolveCashierName: (id) => loadApprovers(defaultStorage(), storeKey)[id] ?? cashierName(id) },
  });
  // Cleared when the store changes (on native nothing remounts this provider on a change of store or a sign-out), and
  // tagged with the store they were made in, as `bound` is, so the new store's first render, before the clear, shows
  // neither.
  const [shown, setShown] = useState<{ storeKey: string; id: string } | null>(null);
  const [closeError, setCloseError] = useState({ storeKey, message: '' });
  // Replaced on every change of store (A, signed out, A again included): a close started before it sets nothing.
  const storeTurn = useRef({});
  useLayoutEffect(() => {
    storeTurn.current = {};
    setShown(null);
    setCloseError({ storeKey, message: '' });
  }, [storeKey]);
  // TallyUI #175 runs one close per register (a second closeSession joins it) and exposes `register.closing`, with
  // which RegisterColumn keeps the count up during a close and shows its Finish closing card only for a closed
  // session that isn't closing: the app no longer masks anything.
  const close: CloseFlow = {
    async run(input, fromCount) {
      const turn = storeTurn.current;
      setCloseError({ storeKey, message: '' });
      try {
        const closure = await register.actions.closeSession(input);
        if (storeTurn.current === turn) setShown({ storeKey, id: closure.id });
        return closure;
      } catch (error) {
        // The card shows its own run's error itself; only the count's would otherwise go unseen.
        if (fromCount && storeTurn.current === turn) {
          setCloseError({ storeKey, message: closeErrorText(error) });
        }
        throw error;
      }
    },
    shown: shown?.storeKey === storeKey ? shown.id : null, dismiss: () => setShown(null),
    error: closeError.storeKey === storeKey ? closeError.message : '',
  };
  const value: RegisterContextValue = {
    refusedUpdates: refusals && refusals.collections === collections && refusals.registerId === registerId ? refusals.rows : undefined,
    registerPending: isRegisterPending({ bindingRead: read !== null, sessionLoading: register.loading, storeOpenFailed }),
    register, registerOutbox, commandTransport, boundRegisterId: current ? current.id : undefined, registerName: current?.name ?? null, registers,
    async bind(id) {
      const choice = registers.find((entry) => entry.id === id);
      if (collections && choice) await bindRegister(collections.sessions, storeKey, choice);
    },
    async unbind() {
      if (collections) await unbindRegister(collections.sessions, storeKey);
    },
    setTenderInProgress, setLiveSale,
    close,
  };
  return <RegisterContext.Provider value={value}>{children}</RegisterContext.Provider>;
}

export function useRegister(): RegisterContextValue {
  const value = useContext(RegisterContext);
  if (!value) throw new Error('useRegister must be used inside RegisterProvider');
  return value;
}

export function useRegisterList(): readonly { id: string; name: string }[] | null {
  return useContext(RegisterContext)?.registers ?? null;
}
