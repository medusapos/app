// @vitest-environment jsdom
// The last closure's sheet over a real order store (memory storage): its closing command's row decides the waiting line.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Closure, OutboxState, RegisterCommand } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RegisterGate, RegisterPanelSheet } from '../components/register';
import { openOrderStore, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { openRegisterFixture } from './register-fixture';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: null }) }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn() }));

const SHORT = 'Waiting for the store to answer.';
const FULL = `${SHORT} It sends by itself.`;
const now = '2026-12-31T16:00:00.000Z';
const lastClosure: Closure = {
  id: 'closure-7', session_id: 'session-7', register_id: 'register-1', number: 7, opened_at: now, closed_at: now,
  till_expected: { cash: 14000 }, expected: { cash: 14000 }, counted: { cash: 14000 }, variance: { cash: 0 },
  period_sales_total_minor: 0, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0,
  unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns: {}, order_ids: [], movement_ids: [], print_count: 0,
};

let sequence = 0;
let store: Awaited<ReturnType<typeof openOrderStore>>;
beforeEach(async () => { store = await openOrderStore(`https://closure-waiting-${++sequence}.test`); });
afterEach(async () => { cleanup(); await store.close(); });

const command = (syncStatus: RegisterCommand['syncStatus'], id = lastClosure.id): RegisterCommand => ({
  key: `closure.submit:${id}`, registerId: 'register-1', seq: 1, commandId: `submit-${id}`, type: 'register.closure.submit',
  version: 1, payload: { closureId: id }, createdAt: now, updatedAt: now, syncStatus,
});

/** Draws the sheet with this command stored, and waits until the till's commands have been read. */
async function mount(row: RegisterCommand, state: Partial<OutboxState>, { blind = false, gate = false } = {}) {
  const { commands } = registerCollections(store.orders);
  await commands.upsert(row);
  const fixture = openRegisterFixture();
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders } as ReturnType<typeof useOutboxContext>);
  vi.mocked(useRegister).mockReturnValue({ ...fixture,
    register: { ...fixture.register, session: null, loading: false, lastClosure, blind },
    registerOutbox: { ...fixture.registerOutbox, state: { pending: 1, sending: false, ...state } } });
  render(<>{gate
    ? <RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0} focus={{ key: 0, handled: { current: 0 } }}>{null}</RegisterGate>
    : <RegisterPanelSheet currency="EUR" store={{ name: 'Shop' }} online open onOpenChange={vi.fn()} />}<PortalHost /></>);
  if (gate) fireEvent.click(screen.getByTestId('open-register-last-closure'));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 100)); });
  expect(screen.getByTestId('last-closure-opened')).toBeTruthy();
  return commands;
}
const line = () => screen.queryByTestId('last-closure-waiting')?.textContent ?? null;

it('L1: a closure whose send failed says it waits and sends by itself, above "Opened"', async () => {
  await mount(command('pending'), { lastRetryReason: 'offline' });
  expect(line()).toBe(FULL);
  expect(screen.getByTestId('last-closure-waiting').compareDocumentPosition(screen.getByTestId('last-closure-opened')))
    .toBe(Node.DOCUMENT_POSITION_FOLLOWING);
});

it('L2: no line while nothing has failed yet', async () => {
  await mount(command('pending'), { rejected: 0, sending: true });
  expect(line()).toBeNull();
});

it.each<[string, Partial<OutboxState>]>([
  ['a refused till update', { rejected: 1 }],
  ['a sign-in', { authRequired: true }],
  ['a refused batch', { refused: { status: 403, reason: 'forbidden' } }],
])('L3: %s holds the closure, so the line does not say it sends by itself', async (_name, state) => {
  await mount(command('pending'), state);
  expect(line()).toBe(SHORT);
  cleanup();
  await mount(command('pending'), { ...state, lastRetryReason: 'offline' });
  expect(line()).toBe(SHORT);
});

it.each(['applied', 'rejected'] as const)('L4: no line once the command is %s', async (syncStatus) => {
  await mount(command(syncStatus), { lastRetryReason: 'offline', rejected: 1 });
  expect(line()).toBeNull();
});

it("L5: another closure's pending command shows no line", async () => {
  await mount(command('pending', 'closure-6'), { lastRetryReason: 'offline' });
  expect(line()).toBeNull();
});

it('L6: the line goes away on the open sheet once the store has the closure', async () => {
  const commands = await mount(command('pending'), { lastRetryReason: 'offline' });
  expect(line()).toBe(FULL);
  await act(async () => { await commands.upsert(command('applied')); });
  await waitFor(() => expect(line()).toBeNull());
  expect(screen.getByTestId('last-closure-opened')).toBeTruthy();
});

it('L7: the sheet behind the open-register card shows it too', async () => {
  await mount(command('pending'), { lastRetryReason: 'offline' }, { gate: true });
  expect(line()).toBe(FULL);
});

it('L8: a blind register shows it', async () => {
  await mount(command('pending'), { lastRetryReason: 'offline' }, { blind: true });
  expect(line()).toBe(FULL);
});
