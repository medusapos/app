// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { RegisterCommandEnvelope, ServerCapabilities } from '@tallyui/core';
import { PortalHost } from '@tallyui/primitives';
import { sessionOpenCommand } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RegisterGate } from '../components/register';
import { RefusedRegisterChip } from '../components/refused-register-chip';
import { closeOrderStores, openOrderStore, registerCollections } from '../lib/order-store';
import { OutboxProvider, useOutboxContext } from '../lib/outbox-context';
import { getDeviceName, useRegister } from '../lib/register-context';
import { NO_POS_ACCESS_MESSAGE, REGISTER_ID_KEY, saveSession } from '../lib/session';
import { SessionProvider, useSession } from '../lib/session-context';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));

let sequence = 0;
let baseUrl: string;
let token: string;
let context: ReturnType<typeof useRegister>;
let outbox: ReturnType<typeof useOutboxContext>;
let session: ReturnType<typeof useSession>;
let fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>;
let responseGate: Promise<void>;

function Probe() {
  context = useRegister();
  outbox = useOutboxContext();
  session = useSession();
  return null;
}
// OutboxProvider mounts the real RegisterProvider over its real order store.
const providers = (showGate = false) => <SessionProvider><OutboxProvider><Probe />
  {showGate && <RefusedRegisterChip currency="EUR" />}
  {showGate && <RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0} focus={{ key: 0, handled: { current: 0 } }}>
    <span>Cart</span>
  </RegisterGate>}
  {showGate && <PortalHost />}
</OutboxProvider></SessionProvider>;
const commands = () => registerCollections(outbox.orders!).commands;
const commandCalls = () => fetchImpl.mock.calls.filter(([url]) => String(url).endsWith('/tally/v1/commands'));
const sent = () => commandCalls().flatMap(([, init]) =>
  (JSON.parse(String(init?.body)).commands as RegisterCommandEnvelope[]));
// Opening a register asks the store for its time first; that read is never held or refused here.
const isClockRead = (url: Parameters<typeof fetch>[0]) => String(url).endsWith('/tally/v1/info');
const clockAnswer = () => new Response(JSON.stringify({ storeTime: new Date().toISOString() }));
const applied: typeof fetch = async (url, init) => {
  if (isClockRead(url)) return clockAnswer();
  await responseGate;
  const batch = JSON.parse(String(init?.body)).commands as RegisterCommandEnvelope[];
  return new Response(JSON.stringify({ results: batch.map((command) => ({ id: command.id, status: 'applied' })) }));
};

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  localStorage.setItem(REGISTER_ID_KEY, 'test-device');
  baseUrl = `https://register-outbox-${++sequence}.test`;
  token = `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature`;
  responseGate = Promise.resolve();
  fetchImpl = vi.fn<typeof fetch>(applied);
  vi.stubGlobal('fetch', fetchImpl);
});
afterEach(async () => {
  cleanup();
  await closeOrderStores();
  vi.unstubAllGlobals();
});

async function mount(capabilities: ServerCapabilities = { orderCreate: 3, register: 1 }) {
  saveSession(localStorage, { baseUrl, email: 'admin@store.test', token, capabilities });
  const view = render(providers());
  await waitFor(() => expect(context.boundRegisterId).toBeNull());
  return view;
}
async function open() {
  await act(async () => { await context.bind('register-1'); });
  await waitFor(() => expect(context.boundRegisterId).toBe('register-1'));
  await act(async () => { await context.register.actions.openSession({ expectedFloatMinor: null, countedFloatMinor: 10000 }); });
  await waitFor(() => expect(context.register.session?.status).toBe('open'));
  return context.register.session!.id;
}
async function expectApplied(commandId: string) {
  await waitFor(async () => {
    expect((await commands().findOne({ selector: { commandId } }).exec())?.syncStatus).toBe('applied');
    expect(context.registerOutbox.state).toMatchObject({ pending: 0, sending: false });
  });
}

it("sends a register.session.open to the store's commands endpoint when the store advertises register 1", async () => {
  let answer!: () => void;
  responseGate = new Promise((resolve) => { answer = resolve; });
  await mount();
  const sessionId = await open();
  await waitFor(() => expect(commandCalls()).toHaveLength(1));
  expect(fetchImpl).toHaveBeenCalledWith(`${baseUrl}/tally/v1/commands`, expect.objectContaining({
    method: 'POST', headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
  }));
  expect(sent()).toEqual([expect.objectContaining({ type: 'register.session.open', deviceId: 'test-device',
    payload: expect.objectContaining({ sessionId, registerId: 'register-1' }) })]);
  await waitFor(() => expect(context.registerOutbox.state.pending).toBe(1));
  await act(async () => { answer(); });
  await expectApplied(sent()[0].id);
});

it('signs out with the no-POS-access notice when the store refuses a register command with 403', async () => {
  await mount();
  fetchImpl.mockImplementation(async (url, init) => {
    if (new URL(String(url)).pathname === '/tally/v1/commands' && init?.method === 'POST') {
      return new Response(JSON.stringify({ type: 'forbidden', message: 'Forbidden' }), { status: 403 });
    }
    return applied(url, init);
  });
  await act(async () => { await context.bind('register-1'); });
  await waitFor(() => expect(context.boundRegisterId).toBe('register-1'));
  try {
    await act(async () => { await context.register.actions.openSession({ expectedFloatMinor: null, countedFloatMinor: 10000 }); });
  } catch {}
  await waitFor(() => {
    expect(session.session).toBeNull();
    expect(session.signOutNotice).toBe(NO_POS_ACCESS_MESSAGE);
  });
});

it('adopts a refused v2 open and unblocks later commands after choosing another register', async () => {
  let refusals = 1;
  fetchImpl.mockImplementation(async (url, init) => {
    if (isClockRead(url) || refusals-- <= 0) return applied(url, init);
    const batch = JSON.parse(String(init?.body)).commands as RegisterCommandEnvelope[];
    return new Response(JSON.stringify({ results: batch.map(({ id }) => ({ id, status: 'rejected',
      error: { code: 'register_session_already_open', message: 'Already open',
        data: { sessionId: 'other-session', openedBy: 'other@store.test', deviceName: 'Counter till', status: 'open' } },
    })) }));
  });
  await mount({ orderCreate: 3, register: 2 });
  await act(async () => { await context.bind('register-1'); });
  await waitFor(() => expect(context.boundRegisterId).toBe('register-1'));
  await act(async () => { await context.register.actions.openSession({ expectedFloatMinor: null, countedFloatMinor: 10000 }); });
  await waitFor(() => {
    expect(context.register.session?.status).toBe('conflict');
    expect(context.register.conflict).toMatchObject({ sessionId: 'other-session', openedBy: 'other@store.test',
      deviceName: 'Counter till', takingOver: false });
  });
  const sessionId = context.register.session!.id;
  expect(sent()[0]).toMatchObject({ type: 'register.session.open', version: 2,
    payload: { sessionId, deviceName: getDeviceName() } });
  await act(async () => { await context.register.actions.chooseAnotherRegister(); });
  await waitFor(() => {
    expect(context.register.session).toBeNull();
    expect(context.registerOutbox.state.pending).toBe(0);
  });
  expect((await registerCollections(outbox.orders!).sessions.findOne(sessionId).exec())?.status).toBe('abandoned');
  await act(async () => { await context.unbind(); });
  await waitFor(() => expect(context.boundRegisterId).toBeNull());
  const freshId = await open();
  await waitFor(() => expect(sent()).toHaveLength(2));
  expect(sent()[1]).toMatchObject({ type: 'register.session.open', payload: { sessionId: freshId } });
  await expectApplied(sent()[1].id);
});

it('queues and sends nothing for a store without register', async () => {
  await mount({ orderCreate: 3 });
  await open();
  // Give asynchronous reconciliation and collection observers time to expose any unwanted command.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  expect(await commands().find().exec()).toHaveLength(0);
  expect(sent().filter((command) => command.type.startsWith('register.'))).toHaveLength(0);
  expect(context.registerOutbox.state).toEqual({ pending: 0, sending: false });
});

it.each([
  { code: 'internal_error', applyBeforeReply: true, retry: true },
  { code: 'register_session_superseded', applyBeforeReply: false, retry: false },
  { code: 'register_session_unknown', applyBeforeReply: false, retry: true },
])('handles a refused pay-in ($code) without double applying it', async ({ code, applyBeforeReply, retry }) => {
  const view = await mount();
  await open();
  await waitFor(() => expect(sent()).toHaveLength(1));
  await expectApplied(sent()[0].id);
  view.rerender(providers(true));
  const ledger = new Map<string, number>();
  const saved = new Map<string, { id: string; status: 'applied' }>();
  const received: RegisterCommandEnvelope[] = [];
  fetchImpl.mockImplementation(async (_url, init) => {
    const batch = JSON.parse(String(init?.body)).commands as RegisterCommandEnvelope[];
    const results = batch.map((command) => {
      received.push(command);
      const replay = saved.get(command.id);
      if (replay) return replay;
      if (received.length > 1 || applyBeforeReply) {
        ledger.set(command.id, (ledger.get(command.id) ?? 0) + 1);
        saved.set(command.id, { id: command.id, status: 'applied' });
      }
      return received.length === 1 ? { id: command.id, status: 'rejected', error: { code, message: 'raw store error' } } : saved.get(command.id);
    });
    return new Response(JSON.stringify({ results }));
  });
  await act(async () => { await context.register.actions.recordMovement({ type: 'paid_in', amountMinor: 123, reason: 'Change' }); });
  fireEvent.click(await screen.findByTestId('header-refused-updates'));
  const dialog = within(await screen.findByTestId('refused-updates-dialog'));
  const notice = dialog.getByTestId('register-refused-updates');
  expect(notice.textContent).not.toContain('raw store error');
  expect(notice.textContent).not.toContain(code);
  expect(received).toHaveLength(1);
  const [first] = received;
  expect(first).toMatchObject({ type: 'register.movement.record', payload: { type: 'paid_in', amountMinor: 123 } });
  expect(ledger.get(first.id) ?? 0).toBe(applyBeforeReply ? 1 : 0);
  if (!retry) {
    expect(dialog.queryByTestId('register-refused-retry')).toBeNull();
    expect((await commands().findOne({ selector: { commandId: first.id } }).exec())?.syncStatus).toBe('rejected');
    expect(received).toEqual([first]);
    return;
  }
  fireEvent.click(dialog.getByTestId('register-refused-retry'));
  await expectApplied(first.id);
  expect(received).toEqual([first, first]);
  expect(ledger.get(first.id)).toBe(1);
  await waitFor(() => expect(screen.queryByTestId('register-refused-updates')).toBeNull());
  expect(screen.queryByTestId('header-refused-updates')).toBeNull();
});

it('sets a superseded pay-in aside without changing or sending the refused command', async () => {
  const view = await mount();
  await act(async () => { await context.bind('register-1'); });
  const at = new Date().toISOString();
  const doc = await commands().insert({ key: 'movement:1', registerId: 'register-1', seq: 1, commandId: 'paid-in',
    type: 'register.movement.record', version: 1, payload: { type: 'paid_in', amountMinor: 123 }, createdAt: at,
    updatedAt: at, syncStatus: 'rejected', error: { code: 'register_session_superseded', message: 'Superseded' } });
  const before = doc.toJSON(true);
  view.rerender(providers(true));
  fireEvent.click(await screen.findByTestId('header-refused-updates'));
  const dialog = within(await screen.findByTestId('refused-updates-dialog'));
  expect(dialog.getByTestId('register-refused-paid-in').textContent).toMatch(/^Pay in/);
  fireEvent.click(dialog.getByTestId('register-refused-set-aside'));
  await waitFor(() => expect(screen.queryByTestId('register-refused-updates')).toBeNull());
  expect(screen.queryByTestId('header-refused-updates')).toBeNull();
  const after = await commands().findOne(doc.key).exec();
  expect(after?.syncStatus).toBe('rejected');
  expect(after?.toJSON(true)).toEqual(before);
  expect(sent()).toEqual([]);
});

async function closeOnStore(register: number[]) {
  await mount();
  fetchImpl.mockImplementation(async (url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/auth/user/emailpass') return new Response(JSON.stringify({ token }));
    if (pathname === '/tally/v1/info') return new Response(JSON.stringify({ contracts: { 'order.create': [3], register },
      registerApproval: { thresholdMinor: 500 } }));
    if (pathname === '/admin/users/me') return new Response('{}', { status: 404 });
    return applied(url, init);
  });
  await act(async () => { await session.signIn(baseUrl, 'admin@store.test', 'password'); });
  expect(session.session?.capabilities?.register).toBe(Math.max(...register));
  await open();
  await act(async () => { await context.register.actions.closeSession({ counted: { cash: 10000 } }); });
  const closure = await waitFor(() => {
    const posted = sent().find((command) => command.type === 'register.closure.submit');
    expect(posted).toBeDefined();
    return posted!;
  });
  await expectApplied(closure.id);
  return closure;
}

it('a 6.11.0 till closes a register on a store whose /info lacks register 4: closure v3 with no openingFloat key', async () => {
  const { version, payload } = await closeOnStore([1, 2, 3]);
  expect(version).toBe(3);
  expect('openingFloat' in payload).toBe(false);
});

it('a 6.11.0 till closes a register on a store whose /info advertises register 4: closure v4 with openingFloat', async () => {
  const { version, payload } = await closeOnStore([1, 2, 3, 4]);
  expect(version).toBe(4);
  expect(payload.openingFloat).toMatchObject({ countedMinor: 10000 });
});

it('sends a command left pending when the app reopens', async () => {
  fetchImpl.mockRejectedValue(new TypeError('offline'));
  const first = await mount();
  const sessionId = await open();
  await waitFor(() => expect(context.registerOutbox.state).toMatchObject({ pending: 1, sending: false, lastRetryReason: 'network' }));
  const [pending] = await commands().find().exec();
  expect(pending.syncStatus).toBe('pending');
  first.unmount();
  await closeOrderStores();
  fetchImpl.mockClear().mockImplementation(applied);
  // Restore the saved session and reopen storage; no action or explicit flush triggers the send.
  render(providers());
  await waitFor(() => expect(sent()).toEqual([expect.objectContaining({ id: pending.commandId,
    type: 'register.session.open', payload: expect.objectContaining({ sessionId }) })]));
  await expectApplied(pending.commandId);
});

it('runs one register outbox per store: a re-render sends each command once', async () => {
  let answer!: () => void;
  responseGate = new Promise((resolve) => { answer = resolve; });
  const view = await mount();
  await open();
  await waitFor(() => expect(commandCalls()).toHaveLength(1));
  const [{ commandId }] = await commands().find().exec();
  await act(async () => { view.rerender(providers()); });
  await act(async () => { answer(); });
  await expectApplied(commandId);
  expect(sent().filter((command) => command.id === commandId)).toHaveLength(1);
});

it('sends no waiting register command to a store that does not advertise register', async () => {
  const store = await openOrderStore(baseUrl);
  const at = new Date().toISOString();
  const command = sessionOpenCommand({ id: 'session-waiting', register_id: 'register-1', status: 'open',
    opened_at_gmt: at, counted_float_minor: 10000, store_key: baseUrl });
  await registerCollections(store.orders).commands.insert({ ...command, registerId: 'register-1', seq: 1,
    commandId: 'waiting-command', createdAt: at, updatedAt: at, syncStatus: 'pending' });

  await mount({ orderCreate: 3 });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  expect(sent().filter((entry) => entry.type.startsWith('register.'))).toHaveLength(0);
  expect((await commands().findOne(command.key).exec())?.syncStatus).toBe('pending');
});

it('a session token change neither restarts the register outbox nor keeps the old token', async () => {
  let answer!: () => void;
  responseGate = new Promise((resolve) => { answer = resolve; });
  const renewed = `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400, renewed: true }))}.signature`;
  // The sign-in again: Medusa's emailpass login, its capabilities read (register 1 still) and the cashier's profile.
  fetchImpl.mockImplementation(async (url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/auth/user/emailpass') return new Response(JSON.stringify({ token: renewed }));
    if (pathname === '/tally/v1/info') return new Response(JSON.stringify({ contracts: { 'order.create': [3], register: [1] } }));
    if (pathname === '/admin/users/me') return new Response('{}', { status: 404 });
    return applied(url, init);
  });
  await mount();
  await open();
  await waitFor(() => expect(sent()).toHaveLength(1));
  const [opened] = sent();
  await act(async () => { await session.signIn(baseUrl, 'admin@store.test', 'password'); });
  expect(session.session?.token).toBe(renewed);
  const afterSignIn = commandCalls().length;
  await act(async () => { answer(); });
  await expectApplied(opened.id);
  await act(async () => {
    await context.register.actions.recordMovement({ type: 'paid_in', amountMinor: 500, reason: 'Change top-up' });
  });
  await waitFor(() => expect(sent().filter((command) => command.id !== opened.id)).toHaveLength(1));
  const [next] = sent().filter((command) => command.id !== opened.id);
  await expectApplied(next.id);

  expect(sent().filter((command) => command.id === opened.id)).toHaveLength(1);
  const carrying = commandCalls().find(([, init]) => String(init?.body).includes(next.id));
  expect(carrying?.[1]?.headers).toMatchObject({ Authorization: `Bearer ${renewed}` });
  expect(commandCalls().slice(afterSignIn).map(([, init]) => (init?.headers as Record<string, string>).Authorization))
    .not.toContain(`Bearer ${token}`);
});

const renewedToken = 'signed-in-again';
const bearers = () => commandCalls().map(([, init]) => new Headers(init?.headers).get('Authorization')!.replace('Bearer ', ''));
const quiet = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
const signInAgain = () => act(async () => { await session.signIn(baseUrl, 'admin@store.test', 'password'); });
function storeAnswers(command: typeof fetch) {
  fetchImpl.mockImplementation(async (url, init) => {
    const { pathname } = new URL(String(url));
    if (pathname === '/auth/user/emailpass') return new Response(JSON.stringify({ token: renewedToken }));
    if (pathname === '/tally/v1/info') return new Response(JSON.stringify({ contracts: { 'order.create': [3], register: [1] } }));
    if (pathname === '/admin/users/me') return new Response('{}', { status: 404 });
    return command(url, init);
  });
}

// Three 401s park the outbox; parked, the token it has gets its one flush too: four requests with the old token.
it.each([
  { when: 'after the outbox parked', held: 0, old: 4 },
  { when: 'while the refused request that parks it is on its way', held: 3, old: 3 },
  { when: 'while the one flush of the old token is on its way', held: 4, old: 4 },
])('sends the waiting register update once with a token that comes $when', async ({ held, old }) => {
  let answer!: () => void;
  const gate = new Promise<void>((resolve) => { answer = resolve; });
  storeAnswers(async (url, init) => {
    if (commandCalls().length === held) await gate;
    return new Headers(init?.headers).get('Authorization') === `Bearer ${renewedToken}`
      ? applied(url, init) : new Response(null, { status: 401 });
  });
  await mount();
  await open();
  await waitFor(() => expect(commandCalls()).toHaveLength(old), { timeout: 6000 });
  if (!held) await waitFor(() => expect(context.registerOutbox.state).toMatchObject({ authRequired: true, sending: false }));
  await signInAgain();
  await act(async () => { answer(); });
  await expectApplied(sent()[0].id);
  await quiet();
  expect(bearers()).toEqual([...Array(old).fill(token), renewedToken]);
  expect(new Set(sent().map(({ id }) => id)).size).toBe(1);
  expect(context.registerOutbox.state.authRequired).toBe(false);
});

it('sends a parked register update only once with a new token the store refuses too', async () => {
  // The refusal takes a moment, as on a real connection: the screen then draws both the sending and the stopped state.
  storeAnswers(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); return new Response(null, { status: 401 }); });
  const view = await mount();
  await open();
  await waitFor(() => expect(commandCalls()).toHaveLength(4), { timeout: 6000 });
  await signInAgain();
  await waitFor(() => expect(commandCalls()).toHaveLength(5));
  for (let draw = 0; draw < 3; draw++) { await quiet(); view.rerender(providers()); }
  await quiet();
  expect(bearers()).toEqual([token, token, token, token, renewedToken]);
  expect(context.registerOutbox.state).toMatchObject({ pending: 1, sending: false, authRequired: true });
});

it('a new token sends nothing by itself while the register outbox only waits to try again', async () => {
  storeAnswers(async () => new Response(null, { status: 503, headers: { 'Retry-After': '60' } }));
  await mount();
  await open();
  await waitFor(() => expect(context.registerOutbox.state.nextAttemptAt).toBeDefined());
  await signInAgain();
  await quiet();
  expect(session.session?.token).toBe(renewedToken);
  expect(bearers()).toEqual([token]);
  expect(context.registerOutbox.state.pending).toBe(1);
});
