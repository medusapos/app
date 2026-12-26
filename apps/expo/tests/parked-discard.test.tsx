// @vitest-environment jsdom
// Discard a parked sale that TallyUI no longer opens. A real RegisterProvider, useRegisterSession, useParkedSales, sale
// screen and order store (memory storage), as in register-live-sale.test.tsx; only the approval request is a stand-in.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { StoreSettings as PricingSettings } from '@tallyui/core';
import {
  createOrderBuilder, PARKED_CASH_CHANGED, PARKED_PENDING_SETTINGS_CHANGED, PARKED_SALE_GONE, PARKED_SALE_SETTINGS_CHANGED,
  PARKED_SALE_SETTINGS_CHANGED_DISCARD, REGISTER_CLOSING, useStoreSettings, writeOrderDraft, type useParkedSales,
} from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProductsScreen from '../app/index';
import { draftsCollection, openOrderStore, registerCollections } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { RegisterProvider, useRegister } from '../lib/register-context';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { fetchStoreSettings, saveCachedSettings, type StoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities } from './pos-connector-mock';
import { openTestRegister } from './register-fixture';
import { setWindowWidth } from './window-width';

/** Every call of the parked sales' two discards, run for real. */
const calls: { name: 'discard' | 'discardWithApproval'; args: unknown[] }[] = [];
vi.mock('@tallyui/pos', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/pos')>();
  return { ...actual, useStoreSettings: vi.fn(), useParkedSales: (...args: Parameters<typeof useParkedSales>) => {
    const sales = actual.useParkedSales(...args);
    return { ...sales,
      discard: (...given: Parameters<typeof sales.discard>) => { calls.push({ name: 'discard', args: given }); return sales.discard(...given); },
      discardWithApproval: (...given: Parameters<typeof sales.discardWithApproval>) => { calls.push({ name: 'discardWithApproval', args: given }); return sales.discardWithApproval(...given); } };
  } };
});
vi.mock('../lib/pos-connector', async (importOriginal) => (await import('./pos-connector-mock')).mockPosConnector(importOriginal));
vi.mock('expo-router', () => ({
  usePathname: () => '/',
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn() },
  Stack: { Screen: ({ options }: { options: { headerRight?: () => ReactNode } }) => options.headerRight?.() },
}));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }], getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn() }));
vi.mock('../lib/store-settings', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

const settings: StoreSettings = { storeName: 'Test shop', currency: 'EUR', location: { id: 'loc', name: 'Main', countryCode: 'dk' } };
// Today prices are without tax; the sales below were parked while prices included it, so a fee's figures move.
const pricing: PricingSettings = { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 } };
const shirt = { id: 'shirt', title: 'Shirt', status: 'published',
  variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] };
const MANAGER = { approvedBy: 'mgr', approvedByName: 'Mia' };

let sequence = 0;
let baseUrl: string;
let store: Awaited<ReturnType<typeof openOrderStore>>;
let approvals: ReturnType<typeof vi.fn<() => Promise<Response>>>;
const holds: (() => void)[] = [];
function products(state: 'synced' | 'offline') {
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [shirt], state, error: null, lastSyncedAt: null,
    stockOverlay: undefined, lastStockCheckAt: null, reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
}
function signedIn(pluginContract: number) {
  const caps = { pluginContract, orderCreate: 4 };
  saveSession(localStorage, { baseUrl, email: 'admin@store.test', capabilities: caps,
    token: `header.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 86400 }))}.signature` });
  capabilities.mockResolvedValue(caps);
}

beforeEach(async () => {
  setWindowWidth(1280, 800);
  calls.length = 0;
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  baseUrl = `https://parked-discard-${++sequence}.test`;
  saveCachedSettings(localStorage, baseUrl, settings);
  signedIn(37);
  approvals = vi.fn(async () => Response.json(MANAGER));
  vi.stubGlobal('fetch', vi.fn(async (url: unknown) => String(url) === `${baseUrl}/tally/v1/release-approvals` ? approvals() : Response.json({}, { status: 404 })));
  vi.mocked(fetchStoreSettings).mockResolvedValue(settings);
  vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: pricing, refresh: () => {} });
  products('synced');
  store = await openOrderStore(baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [],
    record: vi.fn(), flush: vi.fn().mockResolvedValue(undefined), requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true),
    cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn() });
});
afterEach(async () => {
  for (const release of holds.splice(0)) release();
  await act(async () => { for (let turn = 0; turn < 2; turn++) await new Promise((resolve) => setTimeout(resolve, 0)); });
  cleanup();
  await store.close();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

let ctx!: ReturnType<typeof useRegister>;
function Probe() { ctx = useRegister(); return null; }
const Till = () => <SessionProvider><RegisterProvider orders={store.orders} deviceId="test-device"><Probe /><ProductsScreen /></RegisterProvider><PortalHost /></SessionProvider>;
let view: ReturnType<typeof render>;
async function mount() { await act(async () => { view = render(<Till />); }); }

const drafts = () => draftsCollection(store.orders)!;
const draftData = async (id: string) => (await drafts().findOne(id).exec())?.toJSON().data as string | undefined;
const discarded = async (id: string) => JSON.parse((await draftData(id))!).discarded;
const movements = async () => (await registerCollections(store.orders).movements.find().exec()).map((doc) => doc.toJSON());
const approved = () => calls.filter(({ name }) => name === 'discardWithApproval');
const press = async (testID: string) => { const target = await screen.findByTestId(testID); await act(async () => { fireEvent.click(target); }); };

type NewPayment = Parameters<ReturnType<typeof createOrderBuilder>['addPayment']>[0];
/** 10.00 cash; without a session it was taken outside a register session, which TallyUI lets go without a manager. */
const cash = (sessionId?: string): NewPayment =>
  ({ method: 'cash', amountMinor: 1000, status: 'captured', takenAt: new Date().toISOString(), ...(sessionId ? { sessionId } : {}) });
/** 20.00 parked while prices included tax: a shirt and a bag fee of 10.00 each. Today's prices are without tax, so with money on it its figures moved. */
async function park(payment?: NewPayment, edit: (order: Record<string, unknown>) => Record<string, unknown> = (order) => order, currency = 'EUR') {
  const builder = createOrderBuilder({ currency, taxContext: { pricesIncludeTax: true, getTaxRatePpm: () => 250000 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Shirt', unitPrice: { amount: 1000, currency } });
  builder.addFee({ name: 'Bag', amountMinor: 1000 });
  if (payment) builder.addPayment(payment);
  let id = '';
  await act(async () => { id = await writeOrderDraft(drafts(), edit({ ...builder.getSnapshot() }) as never); });
  return id;
}
/** Another tab or till writes the draft. */
async function rewrite(id: string, edit: (order: Record<string, never[]>) => object) {
  await act(async () => { await (await drafts().findOne(id).exec())!.incrementalModify((draft: { data: string }) => ({ ...draft, data: JSON.stringify(edit(JSON.parse(draft.data))) })); });
}
/** Presses the sale's tab, then the button under the refusal, then Discard in TallyUI's panel. */
async function openQuestion(id: string, text = PARKED_SALE_SETTINGS_CHANGED) {
  await press(`open-sale-tab-${id}`);
  expect((await screen.findByTestId('open-sale-refusal')).textContent).toBe(text);
  await press('open-sale-discard');
  await press(`parked-discard-${id}`);
}
async function answer(id: string, given: 'kept' | 'given-back') {
  await press(`parked-cash-${given}-${id}`);
  await press(`parked-discard-confirm-${id}`);
}
async function managerSigns() {
  fireEvent.change(await screen.findByTestId('approval-email'), { target: { value: 'mia@store.test' } });
  fireEvent.change(screen.getByTestId('approval-password'), { target: { value: 'secret' } });
  await press('approval-approve');
}
const panelError = async () => (await screen.findByTestId('parked-sales-error')).textContent;
async function gone(id: string) {
  await waitFor(() => expect(screen.queryByTestId('parked-sales')).toBeNull());
  expect(screen.queryByTestId('open-sale-refusal')).toBeNull();
  expect(screen.queryByTestId('open-sale-discard')).toBeNull();
  expect(screen.queryByTestId(`open-sale-tab-${id}`)).toBeNull();
}
async function close(counted: number) {
  await act(async () => { await ctx.register.actions.closeSession({ counted: { cash: counted } }); });
  const closures = (await registerCollections(store.orders).closures.find().exec()).map((doc) => doc.toJSON());
  return closures.at(-1)!;
}
/** Starts a close whose session write is held, so the register stays closing until `release`. */
async function startClosing() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  holds.push(release);
  let waiting = 0;
  registerCollections(store.orders).sessions.preSave(async () => { waiting++; await held; }, false);
  // The float and the parked sale's 10.00, so the count needs no approval.
  act(() => { void ctx.close.run({ counted: { cash: 11000 } }, false).catch(() => {}); });
  await waitFor(() => expect(waiting).toBe(1));
  await waitFor(() => expect(ctx.register.closing).toBe(true));
}

const isDisabled = (testID: string) => { const el = screen.getByTestId(testID); return el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled === true; };

describe('discard a parked sale that no longer opens', () => {
  it('rows 1, 2, 5 and 19: cash kept; a manager approves, the drawer keeps it, the Z names the sale, and it stays gone', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(session.id));
    const other = await park();
    await openQuestion(id);
    expect(isDisabled(`parked-discard-confirm-${id}`)).toBe(true);
    // The panel lists that one sale only.
    expect(screen.queryByTestId(`parked-row-${other}`)).toBeNull();
    await answer(id, 'kept');
    expect((await screen.findByTestId('approval-context')).textContent)
      .toBe("A manager's admin login approves discarding this sale of €20.00. Paid on it: €10.00. The cash of €10.00 stays in the drawer.");
    await managerSigns();
    await gone(id);
    expect(screen.getByTestId(`open-sale-tab-${other}`)).toBeTruthy();
    expect(await discarded(id)).toMatchObject({ sessionId: session.id, ...MANAGER, cash: { givenBackMinor: 0, keptMinor: 1000 } });
    expect(await movements()).toEqual([]);
    // Another tab opens and a new sale starts.
    await press(`open-sale-tab-${other}`);
    await press('new-sale-tab');
    expect(screen.queryByTestId('open-sale-refusal')).toBeNull();
    view.unmount();
    await mount();
    expect(await screen.findByTestId(`open-sale-tab-${other}`)).toBeTruthy();
    expect(screen.queryByTestId(`open-sale-tab-${id}`)).toBeNull();
    const closure = await close(11000);
    expect(closure).toMatchObject({ expected: { cash: 11000 }, variance: { cash: 0 } });
    expect(closure.breakdowns!.discarded_parked_sales).toEqual([expect.objectContaining({ draft_id: id, approved_by: 'mgr', approved_by_name: 'Mia', cash_kept_minor: 1000 })]);
  });

  it('row 3: cash given back; the leg is voided once, and the till expects the float', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(session.id));
    await openQuestion(id);
    await answer(id, 'given-back');
    expect((await screen.findByTestId('approval-context')).textContent).toMatch(/ The cash of €10\.00 was given back\.$/);
    await managerSigns();
    await gone(id);
    expect(approved()).toHaveLength(1);
    expect(await discarded(id)).toMatchObject({ cash: { givenBackMinor: 1000, keptMinor: 0 } });
    expect(JSON.parse((await draftData(id))!).payments).toEqual([expect.objectContaining({ status: 'voided' })]);
    // Cash of the open session needs no pay-out: voiding its leg takes it out of the expected cash.
    expect(await movements()).toEqual([]);
    const closure = await close(10000);
    expect(closure).toMatchObject({ expected: { cash: 10000 }, variance: { cash: 0 } });
    expect(closure.breakdowns!.discarded_parked_sales).toEqual([expect.objectContaining({ draft_id: id, approved_by: 'mgr', cash_given_back_minor: 1000 })]);
  });

  it('rows 6 and 7: a wrong login keeps the dialog open; Cancel writes nothing and shows no error', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(session.id));
    const before = await draftData(id);
    await openQuestion(id);
    await answer(id, 'kept');
    approvals.mockResolvedValueOnce(Response.json({ code: 'approval_invalid_credentials' }, { status: 401 }));
    await managerSigns();
    expect((await screen.findByTestId('approval-error')).textContent).toBe("That email and password didn't work.");
    approvals.mockResolvedValueOnce(Response.json({ code: 'approval_forbidden', message: "This user can't approve this." }, { status: 403 }));
    await managerSigns();
    await waitFor(() => expect(screen.getByTestId('approval-error').textContent).toBe("This user can't approve this."));
    expect(await draftData(id)).toBe(before);
    await press('approval-cancel');
    await waitFor(() => expect(screen.queryByTestId('approval-dialog')).toBeNull());
    expect(screen.queryByTestId('parked-sales-error')).toBeNull();
    expect(approved()).toEqual([]);
    expect(await draftData(id)).toBe(before);
    await press('parked-sales-dismiss');
    expect(screen.getByTestId('open-sale-discard')).toBeTruthy();
    expect(screen.getByTestId(`open-sale-tab-${id}`)).toBeTruthy();
  });

  // TallyUI only refuses a sale that holds money, so a sale without any opens; the one it lets go without a manager is
  // cash taken outside a register session.
  it.each(['synced', 'offline'] as const)('rows 8 and 13: a sale TallyUI lets go is discarded without a manager or a cash question (%s)', async (state) => {
    products(state);
    await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash());
    await openQuestion(id, PARKED_SALE_SETTINGS_CHANGED_DISCARD);
    expect(screen.queryByTestId(`parked-cash-${id}`)).toBeNull();
    await press(`parked-discard-confirm-${id}`);
    await gone(id);
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    expect(calls).toEqual([{ name: 'discard', args: [id] }]);
    expect(await draftData(id)).toBeUndefined();
  });

  it('row 9: a payment that was entered but never completed asks a manager', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(), (order) => ({ ...order, enteredPayment: { paymentId: 'entered-1', method: 'external', amountMinor: 1000, at: new Date().toISOString() } }));
    await openQuestion(id);
    await press(`parked-discard-confirm-${id}`);
    await managerSigns();
    await gone(id);
    expect(await discarded(id)).toMatchObject({ sessionId: session.id, ...MANAGER });
  });

  it('row 10: a payment still in progress keeps its refusal and has no button', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park({ method: 'external', amountMinor: 1000, status: 'pending', sessionId: session.id } as NewPayment, (order) => ({ ...order, totalMinor: 1999 }));
    const before = await draftData(id);
    await press(`open-sale-tab-${id}`);
    expect((await screen.findByTestId('open-sale-refusal')).textContent).toBe(PARKED_PENDING_SETTINGS_CHANGED);
    expect(screen.queryByTestId('open-sale-discard')).toBeNull();
    expect(await draftData(id)).toBe(before);
  });

  it('row 11: another refusal has no button, and replaces the one that had it', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(session.id));
    const dollars = await park(cash(session.id), undefined, 'USD');
    await press(`open-sale-tab-${id}`);
    expect(await screen.findByTestId('open-sale-discard')).toBeTruthy();
    await press(`open-sale-tab-${dollars}`);
    await waitFor(() => expect(screen.getByTestId('open-sale-refusal').textContent).toBe('That parked sale is in another currency'));
    expect(screen.queryByTestId('open-sale-discard')).toBeNull();
    await press(`open-sale-tab-${id}`);
    expect(await screen.findByTestId('open-sale-discard')).toBeTruthy();
    await startClosing();
    await press(`open-sale-tab-${id}`);
    await waitFor(() => expect(screen.getByTestId('open-sale-refusal').textContent).toBe(REGISTER_CLOSING));
    expect(screen.queryByTestId('open-sale-discard')).toBeNull();
  });

  it.each([
    ['offline', () => products('offline'), 'Connect to discard a sale that holds a payment.'],
    ['on an older plugin', () => signedIn(36), "This store's MedusaPOS plugin can't approve a discard yet."],
  ])('row 12: a sale with money cannot be discarded %s', async (_name, arrange, text) => {
    arrange();
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(session.id));
    const before = await draftData(id);
    await openQuestion(id);
    await answer(id, 'kept');
    expect(await panelError()).toBe(text);
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    expect(approved()).toEqual([]);
    expect(await draftData(id)).toBe(before);
  });

  it('row 14: a close that starts while the panel is open refuses the discard, the resume and the park', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(session.id));
    const before = await draftData(id);
    await press(`open-sale-tab-${id}`);
    await screen.findByTestId('open-sale-discard');
    // Rung up after the refusal: the tab press itself parks the cart it leaves.
    await press('product-tile-Shirt');
    await press('open-sale-discard');
    await press(`parked-discard-${id}`);
    await startClosing();
    await answer(id, 'kept');
    expect(await panelError()).toBe(REGISTER_CLOSING);
    expect(calls).toEqual([]);
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    // The panel's Resume and Park go through the app's own switch, which knows of the close.
    await press(`parked-discard-cancel-${id}`);
    await press(`parked-resume-${id}`);
    expect(await panelError()).toBe(REGISTER_CLOSING);
    expect(isDisabled('parked-sales-park')).toBe(false);
    await press('parked-sales-park');
    expect(await panelError()).toBe(REGISTER_CLOSING);
    expect(await draftData(id)).toBe(before);
    expect((await drafts().find().exec()).filter((doc) => !JSON.parse(doc.toJSON().data).live)).toHaveLength(1);
  });

  it('row 14: a close that starts while the manager types refuses the discard after the approval', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(session.id));
    const before = await draftData(id);
    await openQuestion(id);
    await answer(id, 'kept');
    await screen.findByTestId('approval-dialog');
    await startClosing();
    await managerSigns();
    expect(await panelError()).toBe(REGISTER_CLOSING);
    expect(approved()).toEqual([]);
    expect(await draftData(id)).toBe(before);
  });

  it('the discard is recorded in the session that is open after the approval', async () => {
    const first = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(first.id));
    await openQuestion(id);
    await answer(id, 'kept');
    await screen.findByTestId('approval-dialog');
    await close(11000);
    let second!: Awaited<ReturnType<typeof openTestRegister>>;
    await act(async () => { second = await openTestRegister(store.orders, baseUrl); });
    await waitFor(() => expect(ctx.register.session?.id).toBe(second.id));
    await managerSigns();
    await waitFor(async () => expect((await discarded(id))?.sessionId).toBe(second.id));
  });

  it('row 15: with no register session open a sale with money is refused with what to do first', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(session.id));
    await close(11000);
    const before = await draftData(id);
    await openQuestion(id);
    await answer(id, 'kept');
    expect(await panelError()).toBe('Open the register first, then discard this sale.');
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    expect(approved()).toEqual([]);
    expect(await draftData(id)).toBe(before);
  });

  it("row 16: an earlier session's cash given back is one pay-out in the open session; the closed one keeps its figures", async () => {
    const first = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(first.id));
    const closed = JSON.stringify(await close(11000));
    let second!: Awaited<ReturnType<typeof openTestRegister>>;
    await act(async () => { second = await openTestRegister(store.orders, baseUrl); });
    await waitFor(() => expect(ctx.register.session?.id).toBe(second.id));
    await openQuestion(id);
    await answer(id, 'given-back');
    await managerSigns();
    await gone(id);
    expect(await movements()).toEqual([expect.objectContaining({ session_id: second.id, type: 'paid_out', amountMinor: 1000 })]);
    const closures = (await registerCollections(store.orders).closures.find().exec()).map((doc) => JSON.stringify(doc.toJSON()));
    expect(closures).toEqual([closed]);
  });

  it('row 17: cash that changed while the manager typed is refused in the panel, and nothing is written', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(session.id));
    await openQuestion(id);
    await answer(id, 'kept');
    await screen.findByTestId('approval-dialog');
    await rewrite(id, (order) => ({ ...order, payments: [...order.payments, { ...cash(session.id), id: 'second-leg', amountMinor: 200 }] }));
    const before = await draftData(id);
    await managerSigns();
    expect(await panelError()).toBe(PARKED_CASH_CHANGED);
    expect(await draftData(id)).toBe(before);
  });

  it('row 17: a sale opened elsewhere while the manager typed says so in the panel, which then closes', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(session.id));
    await openQuestion(id);
    await answer(id, 'kept');
    await screen.findByTestId('approval-dialog');
    await act(async () => { await (await drafts().findOne(id).exec())!.remove(); });
    await managerSigns();
    expect(await panelError()).toBe(PARKED_SALE_GONE);
    expect(await draftData(id)).toBeUndefined();
    await press('parked-sales-dismiss');
    expect(screen.queryByTestId('open-sale-discard')).toBeNull();
  });
});
