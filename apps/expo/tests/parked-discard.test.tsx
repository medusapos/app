// @vitest-environment jsdom
// Discard a parked sale that TallyUI no longer opens. A real RegisterProvider, useRegisterSession, useParkedSales, sale
// screen and order store (memory storage), as in register-live-sale.test.tsx; only the approval request is a stand-in.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ParkedSales } from '@tallyui/components';
import type { ComponentProps, ReactNode } from 'react';
import type { StoreSettings as PricingSettings } from '@tallyui/core';
import {
  createOrderBuilder, PARKED_CASH_CHANGED, PARKED_PENDING_SETTINGS_CHANGED, PARKED_SALE_GONE, PARKED_SALE_SETTINGS_CHANGED,
  PARKED_SALE_SETTINGS_CHANGED_DISCARD, REGISTER_CLOSING, useStoreSettings, writeOrderDraft, type useParkedSales,
} from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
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
/** What the discard panel was last given. */
let panel!: ComponentProps<typeof ParkedSales>;
vi.mock('@tallyui/components', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/components')>();
  return { ...actual, ParkedSales: (props: typeof panel) => { panel = props; return <actual.ParkedSales {...props} />; } };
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
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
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
    cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn() });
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
/** 10.00 cash; without a session it was taken outside a register session. */
const cash = (sessionId?: string): NewPayment =>
  ({ method: 'cash', amountMinor: 1000, status: 'captured', takenAt: new Date().toISOString(), ...(sessionId ? { sessionId } : {}) });
/** 20.00 parked while prices included tax: a shirt and a bag fee of 10.00 each. Today's prices are without tax, so with money on it its figures moved. */
async function park(payment?: NewPayment | NewPayment[], edit: (order: Record<string, unknown>) => Record<string, unknown> = (order) => order, currency = 'EUR') {
  const builder = createOrderBuilder({ currency, taxContext: { pricesIncludeTax: true, getTaxRatePpm: () => 250000 } });
  builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Shirt', unitPrice: { amount: 1000, currency } });
  builder.addFee({ name: 'Bag', amountMinor: 1000 });
  for (const leg of payment ? [payment].flat() : []) builder.addPayment(leg);
  let id = '';
  await act(async () => { id = await writeOrderDraft(drafts(), edit({ ...builder.getSnapshot() }) as never); });
  return id;
}
/** The payments belong to a refused order that this sale re-opened: TallyUI lets such a sale go without a manager. */
const reopened = (order: Record<string, unknown>) => ({ ...order, payments: (order.payments as object[]).map((leg) => ({ ...leg, reopened: true })) });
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
/** A sale parked in the open session, its tab pressed and refused with the Discard button. */
async function refused(payment: (sessionId: string) => NewPayment | NewPayment[] = cash, text = PARKED_SALE_SETTINGS_CHANGED,
  edit?: Parameters<typeof park>[1]) {
  const session = await openTestRegister(store.orders, baseUrl);
  await mount();
  const id = await park(payment(session.id), edit);
  await press(`open-sale-tab-${id}`);
  expect((await screen.findByTestId('open-sale-refusal')).textContent).toBe(text);
  expect(screen.getByTestId('open-sale-discard')).toBeTruthy();
  return { id, session, before: await draftData(id) };
}
async function openPanel(id: string) { await press('open-sale-discard'); await press(`parked-discard-${id}`); }
async function untouched(id: string, before: string | undefined) {
  expect(calls.filter(({ name }) => name === 'discardWithApproval')).toEqual([]);
  expect(await movements()).toEqual([]);
  expect(await draftData(id)).toBe(before);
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

  // A sale whose only money belongs to the refused order it re-opened: TallyUI lets it go without a manager.
  it.each(['synced', 'offline'] as const)('rows 8 and 13: a sale TallyUI lets go is discarded without a manager or a cash question (%s)', async (state) => {
    products(state);
    await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash(), reopened);
    await openQuestion(id, PARKED_SALE_SETTINGS_CHANGED_DISCARD);
    expect(screen.queryByTestId(`parked-cash-${id}`)).toBeNull();
    await press(`parked-discard-confirm-${id}`);
    await gone(id);
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    expect(calls).toEqual([{ name: 'discard', args: [id] }]);
    expect(await draftData(id)).toBeUndefined();
  });

  it('cash taken outside a register session asks a manager too', async () => {
    const session = await openTestRegister(store.orders, baseUrl);
    await mount();
    const id = await park(cash());
    await openQuestion(id);
    expect(screen.queryByTestId(`parked-cash-${id}`)).toBeNull();
    await press(`parked-discard-confirm-${id}`);
    expect((await screen.findByTestId('approval-context')).textContent)
      .toBe("A manager's admin login approves discarding this sale of €20.00. Paid on it: €10.00.");
    expect(await discarded(id)).toBeUndefined();
    await managerSigns();
    await gone(id);
    expect(approved()).toHaveLength(1);
    expect(await discarded(id)).toMatchObject({ sessionId: session.id, ...MANAGER });
  });

  it('offline, cash taken outside a register session cannot be discarded', async () => {
    products('offline');
    const { id, before } = await refused(() => cash());
    await openPanel(id);
    await press(`parked-discard-confirm-${id}`);
    expect(await panelError()).toBe('Connect to discard a sale that holds a payment.');
    await untouched(id, before);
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
    ['on an older plugin', () => signedIn(36), "This store's MedusaPOS plugin can't approve a discard yet. Update the plugin on the store."],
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

  it('row 17: a sale opened elsewhere while the manager typed says so in the panel, which stays until its X', async () => {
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

  it('the panel closes when its sale leaves the parked list while nothing runs', async () => {
    const { id } = await refused();
    await press('open-sale-discard');
    expect(screen.getByTestId(`parked-row-${id}`)).toBeTruthy();
    await act(async () => { await (await drafts().findOne(id).exec())!.remove(); });
    await waitFor(() => expect(screen.queryByTestId('parked-sales')).toBeNull());
  });

  it('row 12: with the products synced and the network off, a sale with money cannot be discarded', async () => {
    const { id, before } = await refused();
    const onLine = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    holds.push(() => onLine.mockRestore());
    act(() => { window.dispatchEvent(new Event('offline')); });
    await openPanel(id);
    await answer(id, 'kept');
    expect(await panelError()).toBe('Connect to discard a sale that holds a payment.');
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    await untouched(id, before);
  });

  it('Discard pressed twice quickly asks one approval and discards once', async () => {
    const { id } = await refused();
    await openPanel(id);
    await press(`parked-cash-kept-${id}`);
    const confirm = screen.getByTestId(`parked-discard-confirm-${id}`);
    await act(async () => { fireEvent.click(confirm); fireEvent.click(confirm); });
    await managerSigns();
    await gone(id);
    expect(approvals).toHaveBeenCalledTimes(1);
    expect(approved()).toHaveLength(1);
  });

  it.each(['at the confirm', 'after the approval'])('D7: a drawer that is being counted %s refuses the discard', async (moment) => {
    const { id, before } = await refused();
    const count = () => act(async () => { await ctx.register.actions.startCounting(); });
    await openPanel(id);
    if (moment === 'at the confirm') await count();
    await answer(id, 'kept');
    if (moment === 'after the approval') { await screen.findByTestId('approval-dialog'); await count(); await managerSigns(); }
    expect(await panelError()).toBe('The drawer is being counted. Cancel the count, or finish it and open the register again, then discard this sale.');
    expect(screen.queryByTestId('approval-dialog')).toBeNull();
    await untouched(id, before);
  });

  describe('money that is not cash', () => {
    const card = (amountMinor: number): NewPayment => ({ method: 'external', amountMinor, status: 'captured', takenAt: new Date().toISOString(), sessionId: 'session' });
    const total = "A manager's admin login approves discarding this sale of €20.00. Paid on it: €10.00.";
    const context = async () => (await screen.findByTestId('approval-context')).textContent;

    it("D11: a card payment alone isn't refunded by the discard, and the manager reads so", async () => {
      const { id } = await refused(() => card(1000));
      await openPanel(id);
      await press(`parked-discard-confirm-${id}`);
      expect(await context()).toBe(`${total} The €10.00 paid by card isn't refunded by this.`);
      await managerSigns();
      await gone(id);
      expect(JSON.parse((await draftData(id))!).payments).toEqual([expect.objectContaining({ method: 'external', status: 'captured', amountMinor: 1000 })]);
    });

    it('D11: beside cash only the card amount is named; money that was not captured is not', async () => {
      const { id } = await refused((session) => [{ ...cash(session), amountMinor: 600 }, card(400), { ...card(300), status: 'failed' }]);
      await openPanel(id);
      await answer(id, 'given-back');
      expect(await context()).toBe(`${total} The €4.00 paid by card isn't refunded by this. The cash of €6.00 was given back.`);
      await managerSigns();
      await gone(id);
      expect(await discarded(id)).toMatchObject({ cash: { givenBackMinor: 600, keptMinor: 0 } });
    });

    it.each([
      ['named without an amount when there is any', 400, " Money paid by card isn't refunded by this. The cash of €6.00 stays in the drawer."],
      ['left out when all of it is cash', 0, ' The cash of €10.00 stays in the drawer.'],
    ])('D11: payments that cannot be read are %s', async (_name, onCard, rest) => {
      const { id } = await refused((session) => [{ ...cash(session), amountMinor: 1000 - onCard }, ...(onCard ? [card(onCard)] : [])]);
      await openPanel(id);
      await press(`parked-cash-kept-${id}`);
      // TallyUI's own read of the draft comes first, then the app's.
      const findOne = drafts().findOne.bind(drafts());
      const read = vi.spyOn(drafts(), 'findOne').mockImplementationOnce(findOne).mockImplementationOnce(() => { throw new Error('unreadable'); });
      await press(`parked-discard-confirm-${id}`);
      expect(await context()).toBe(total + rest);
      expect(read).toHaveBeenCalledTimes(2);
      read.mockRestore();
    });
  });

  describe("the store's settings change after the refusal", () => {
    const CHANGED = "The store's settings changed. Press the sale's tab again to see whether it opens now.";
    const dollars: PricingSettings = { ...pricing, currency: 'USD' };
    const asParked: PricingSettings = { ...pricing, pricesIncludeTax: true };
    const otherRate: PricingSettings = { ...pricing, taxRatesPpm: { default: 100000 } };
    const change = async (next: PricingSettings) => {
      vi.mocked(useStoreSettings).mockReturnValue({ state: 'ready', settings: next, refresh: () => {} });
      await act(async () => { view.rerender(<Till />); });
    };
    const refusal = () => screen.queryByTestId('open-sale-refusal')?.textContent;
    const changes = [['another currency', dollars], ['the settings it was parked under', asParked], ['another tax rate', otherRate]] as const;
    /** The panel is closed, the button gone, and nothing was asked or written. */
    async function shut(id: string, before: string | undefined) {
      expect(screen.queryByTestId('parked-sales')).toBeNull();
      expect(screen.queryByTestId('open-sale-discard')).toBeNull();
      expect(screen.getByTestId(`open-sale-tab-${id}`)).toBeTruthy();
      await untouched(id, before);
    }

    it.each([
      [...changes[0], 'That parked sale is in another currency'], [...changes[1], undefined], [...changes[2], PARKED_SALE_SETTINGS_CHANGED],
    ])('D2 and D5: %s takes the button away, and the tab asks TallyUI afresh', async (_name, next, answered) => {
      const { id, before } = await refused();
      await change(next);
      await shut(id, before);
      await press(`open-sale-tab-${id}`);
      await waitFor(() => expect(refusal()).toBe(answered));
      expect(screen.queryByTestId('open-sale-discard') !== null).toBe(answered === PARKED_SALE_SETTINGS_CHANGED);
    });

    it.each(changes)('D3 and D5: %s closes the open panel before Discard is confirmed', async (_name, next) => {
      const { id, before } = await refused();
      await openPanel(id);
      await press(`parked-cash-kept-${id}`);
      await change(next);
      await shut(id, before);
      expect(screen.queryByTestId('approval-dialog')).toBeNull();
    });

    it.each(changes)('D4 and D5: %s while the manager types: nothing is discarded, and the cashier reads why', async (_name, next) => {
      const { id, before } = await refused();
      await openPanel(id);
      await answer(id, 'given-back');
      await screen.findByTestId('approval-dialog');
      await change(next);
      expect(screen.queryByTestId('parked-sales')).toBeNull();
      await managerSigns();
      await waitFor(() => expect(refusal()).toBe(CHANGED));
      await shut(id, before);
    });

    it('D4: the settings are checked before the register, and once more after the wait for its session', async () => {
      const { id, session, before } = await refused();
      await openPanel(id);
      await answer(id, 'kept');
      await screen.findByTestId('approval-dialog');
      let open!: (id: string) => void;
      const requireOpen = vi.spyOn(ctx.register, 'requireOpen').mockReturnValue(new Promise((resolve) => { open = resolve; }));
      await managerSigns();
      await waitFor(() => expect(requireOpen).toHaveBeenCalled());
      await change(dollars);
      await act(async () => { open(session.id); });
      await waitFor(() => expect(refusal()).toBe(CHANGED));
      await shut(id, before);
      // Pressed again under the first settings; this time the register closes as well.
      await change(pricing);
      await press(`open-sale-tab-${id}`);
      await openPanel(id);
      await answer(id, 'kept');
      await screen.findByTestId('approval-dialog');
      await startClosing();
      await change(asParked);
      await managerSigns();
      await waitFor(() => expect(refusal()).toBe(CHANGED));
      await untouched(id, before);
    });

    it('D3: a press that still belongs to the old settings discards nothing, also without a manager', async () => {
      const { id, before } = await refused(() => cash(), PARKED_SALE_SETTINGS_CHANGED_DISCARD, reopened);
      await press('open-sale-discard');
      const { onDiscard } = panel;
      await change(dollars);
      await act(async () => { await expect(onDiscard(id)).rejects.toThrow(CHANGED); });
      expect(refusal()).toBe(CHANGED);
      await shut(id, before);
    });

    it('D6: the same settings read again keep the button and the panel', async () => {
      const { id } = await refused();
      const again = () => change({ ...pricing, taxRatesPpm: { ...pricing.taxRatesPpm } });
      await again();
      await openPanel(id);
      await again();
      await answer(id, 'kept');
      await again();
      await managerSigns();
      await gone(id);
      expect(approved()).toHaveLength(1);
    });

    it.each(['the same', 'changed'])('D12: the X leaves the panel while the discard is written; a failure is readable (settings %s)', async (state) => {
      const { id, before } = await refused();
      await openPanel(id);
      await answer(id, 'kept');
      await screen.findByTestId('approval-dialog');
      await press('parked-sales-dismiss');
      expect(screen.getByTestId('parked-sales')).toBeTruthy();
      let fail!: () => void;
      const written = new Promise<void>((_, reject) => { fail = () => reject(new Error('The disk is full')); });
      drafts().preSave(() => written, false);
      await managerSigns();
      await waitFor(() => expect(approved()).toHaveLength(1));
      await press('parked-sales-dismiss');
      expect(screen.getByTestId('parked-sales')).toBeTruthy();
      if (state === 'changed') await change(dollars);
      await act(async () => { fail(); });
      if (state === 'changed') await waitFor(() => expect(refusal()).toContain('The disk is full'));
      else {
        expect(await panelError()).toContain('The disk is full');
        await press('parked-sales-dismiss');
        // The refusal keeps its own words and its button, so the cashier can try again.
        expect(refusal()).toBe(PARKED_SALE_SETTINGS_CHANGED);
        expect(screen.getByTestId('open-sale-discard')).toBeTruthy();
      }
      expect(screen.queryByTestId('parked-sales')).toBeNull();
      expect(await draftData(id)).toBe(before);
    });
  });
});
