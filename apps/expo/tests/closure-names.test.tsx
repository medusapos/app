// @vitest-environment jsdom
// The cashiers' names on a stored closure: a real RegisterProvider and useRegisterSession over a real order store
// (memory storage). The register's actions are called directly; register-screen.test.tsx covers the buttons.
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { RegisterCommandEnvelope, ServerCapabilities } from '@tallyui/core';
import { createOrderBuilder, exportCsv, finalizeOrder, type Closure } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { rememberApprover } from '../lib/approval';
import { rememberCashierName } from '../lib/cashiers';
import { openOrderStore, registerCollections } from '../lib/order-store';
import { RegisterProvider, useRegister } from '../lib/register-context';
import { csvLabel } from '../lib/reports';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { openTestRegister } from './register-fixture';

vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));

const ANN = 'admin@store.test'; // openTestRegister's opener
const BEN = 'ben@store.test';

let sequence = 0;
let baseUrl: string;
let store: Awaited<ReturnType<typeof openOrderStore>>;
let fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>;
let ctx: ReturnType<typeof useRegister>;
function Probe() { ctx = useRegister(); return null; }

beforeEach(async () => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    const { commands } = JSON.parse(String(init?.body)) as { commands: RegisterCommandEnvelope[] };
    return Response.json({ results: commands.map(({ id }) => ({ id, status: 'applied' })) });
  });
  vi.stubGlobal('fetch', fetchImpl);
  baseUrl = `https://closure-names-${++sequence}.test`;
  store = await openOrderStore(baseUrl);
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
});

/** Starts the till with this cashier signed in. */
async function start(email: string, name?: string, capabilities?: ServerCapabilities) {
  saveSession(localStorage, { baseUrl, email, name, capabilities,
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
  await act(async () => {
    render(<SessionProvider><RegisterProvider orders={store.orders} deviceId="test-device"><Probe /></RegisterProvider></SessionProvider>);
  });
}
type CloseInput = Parameters<typeof ctx.register.actions.closeSession>[0];
/** Closes the open session, and reads the closure back from storage. */
async function close(input: Partial<CloseInput> = {}): Promise<Closure> {
  await waitFor(() => expect(ctx.register.session?.status).toBe('open'));
  let id = '';
  await act(async () => { id = (await ctx.register.actions.closeSession({ counted: { cash: 10000 }, ...input })).id; });
  return (await closureDoc(id)).toMutableJSON() as Closure;
}
const closureDoc = async (id: string) => (await registerCollections(store.orders).closures.findOne(id).exec())!;
/** A card sale in the session (it leaves the cash count alone), rung up by `cashierRef`. */
async function sell(sessionId: string, cashierRef: string) {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
  builder.addLine({ productId: 'shirt', name: 'Shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
  builder.addPayment({ method: 'external', amountMinor: 1200, sessionId });
  await store.orders.insert({ ...finalizeOrder(builder.getSnapshot(), { now: new Date(), cashierRef, registerId: 'register-1' }),
    syncStatus: 'applied', sessionId });
}

it("stores the signed-in cashier's name beside their email, before a name remembered for them", async () => {
  rememberCashierName(localStorage, baseUrl, ANN, 'Annie Before');
  await openTestRegister(store.orders, baseUrl);
  await start(ANN, 'Ann Archer');
  const closure = await close();
  expect(closure.closed_by).toBe(ANN);
  expect(closure.breakdowns).toMatchObject({ closed_by_name: 'Ann Archer', opened_by: ANN, opened_by_name: 'Ann Archer' });
});

it.each([['no name', undefined], ['a name of spaces', '   ']])('stores the remembered name when the session has %s', async (_, name) => {
  rememberCashierName(localStorage, baseUrl, ANN, 'Ann Archer');
  await openTestRegister(store.orders, baseUrl);
  await start(ANN, name);
  const closure = await close();
  expect(closure.closed_by).toBe(ANN);
  expect(closure.breakdowns).toMatchObject({ closed_by_name: 'Ann Archer', opened_by: ANN, opened_by_name: 'Ann Archer' });
});

it.each([
  ['nothing is known', undefined, undefined],
  ['every name is spaces', '  ', '   '],
])('stores the email as the name when %s', async (_, name, remembered) => {
  // Written as storage could hold it: rememberCashierName itself refuses a blank name.
  if (remembered) localStorage.setItem(`medusapos.cashiers.${baseUrl}`, JSON.stringify({ [ANN]: remembered, [BEN]: remembered }));
  const session = await openTestRegister(store.orders, baseUrl);
  await sell(session.id, ANN);
  await start(BEN, name);
  const closure = await close();
  expect(closure.closed_by).toBe(BEN);
  expect(closure.breakdowns).toMatchObject({ closed_by_name: BEN, opened_by: ANN, opened_by_name: ANN, cashiers: [{ id: ANN, name: ANN }] });
});

it('does not use a name remembered for another store', async () => {
  for (const email of [ANN, BEN]) rememberCashierName(localStorage, 'https://other.test', email, 'Someone Else');
  await openTestRegister(store.orders, baseUrl);
  await start(BEN);
  expect((await close()).breakdowns).toMatchObject({ closed_by_name: BEN, opened_by_name: ANN });
});

it("stores the opener's and the closer's own names, with their emails as the ids", async () => {
  const session = await openTestRegister(store.orders, baseUrl);
  await sell(session.id, ANN);
  await sell(session.id, 'cleo@store.test');
  await start(BEN, 'Ben Boyd');
  // Remembered after the till started: the names are read when the closure is written.
  rememberCashierName(localStorage, baseUrl, ANN, 'Ann Archer');
  const closure = await close();
  expect(closure.closed_by).toBe(BEN);
  expect(closure.breakdowns).toMatchObject({ opened_by: ANN, opened_by_name: 'Ann Archer', closed_by_name: 'Ben Boyd' });
  expect(closure.breakdowns.cashiers).toHaveLength(2);
  expect(closure.breakdowns.cashiers).toEqual(expect.arrayContaining([
    { id: ANN, name: 'Ann Archer' }, { id: 'cleo@store.test', name: 'cleo@store.test' }]));
});

it("resolves an id kept in both lists to the approver's name", async () => {
  rememberCashierName(localStorage, baseUrl, ANN, 'Ann the cashier');
  rememberApprover(localStorage, baseUrl, ANN, 'Ann the approver');
  await openTestRegister(store.orders, baseUrl);
  await start(BEN, 'Ben Boyd');
  const { breakdowns } = await close({ approvedBy: ANN }); // No name with the approval, as on a close resumed after a restart.
  expect(breakdowns).toMatchObject({ approved_by: ANN, approved_by_name: 'Ann the approver', opened_by_name: 'Ann the approver', closed_by_name: 'Ben Boyd' });
});

it('sends the store the ids only: no name in any command for the open, the cash movement or the close', async () => {
  rememberCashierName(localStorage, baseUrl, ANN, 'Ann Archer');
  await start(ANN, 'Ann Archer', { orderCreate: 4, register: 8 });
  await act(async () => { await ctx.bind('register-1'); });
  await waitFor(() => expect(ctx.boundRegisterId).toBe('register-1'));
  await act(async () => { await ctx.register.actions.openSession({ expectedFloatMinor: null, countedFloatMinor: 10000 }); });
  await waitFor(() => expect(ctx.register.session?.status).toBe('open'));
  await act(async () => { await ctx.register.actions.recordMovement({ type: 'paid_in', amountMinor: 500, reason: 'Change' }); });
  const closure = await close({ counted: { cash: 10500 } });
  expect(closure.breakdowns.closed_by_name).toBe('Ann Archer');
  const { commands } = registerCollections(store.orders);
  const queued = await waitFor(async () => {
    const rows = (await commands.find().exec()).map((doc) => doc.toJSON());
    expect(rows.map(({ type }) => type)).toContain('register.closure.submit');
    expect(rows.every(({ syncStatus }) => syncStatus === 'applied')).toBe(true);
    return rows;
  });
  const payload = (type: string) => queued.find((row) => row.type === type)?.payload;
  expect(payload('register.session.open')).toMatchObject({ openedBy: ANN });
  expect(payload('register.movement.record')).toMatchObject({ createdBy: ANN });
  expect(payload('register.closure.submit')).toMatchObject({ closedBy: ANN });
  const sent = fetchImpl.mock.calls.map(([, init]) => String(init?.body));
  expect(sent.join()).toContain('register.closure.submit');
  for (const text of [JSON.stringify(queued), ...sent]) expect(text).not.toMatch(/Ann|Archer/);
});

it('leaves a closure stored with the email as its name alone, and the CSV shows each row as stored', async () => {
  await openTestRegister(store.orders, baseUrl);
  await start(ANN);
  const old = await close();
  expect(old.breakdowns.closed_by_name).toBe(ANN);
  const before = (await closureDoc(old.id)).toJSON(true);
  cleanup();

  rememberCashierName(localStorage, baseUrl, ANN, 'Ann Archer');
  await openTestRegister(store.orders, baseUrl);
  await start(ANN, 'Ann Archer');
  const fresh = await close();
  expect(fresh.id).not.toBe(old.id);
  // With its revision, so a rewrite of the same data shows too.
  expect((await closureDoc(old.id)).toJSON(true)).toEqual(before);

  const rows = [old.id, fresh.id].map(async (id) => (await closureDoc(id)).toMutableJSON() as Closure);
  const [header, ...lines] = exportCsv(await Promise.all(rows), 2, csvLabel).split('\r\n').map((line) => line.split(','));
  const closer = header.findIndex((cell) => cell.includes(csvLabel('reports.csv_closer')));
  expect(closer).toBeGreaterThan(-1);
  expect(lines.slice(0, 2).map((line) => line[closer].replaceAll('"', ''))).toEqual([ANN, 'Ann Archer']);
});
