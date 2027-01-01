// @vitest-environment jsdom
// v2's offline tender (docs getting-started/offline off-2/off-3): ask before a deferred take, refuse a reader take.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ProductsScreen from '../components/sale-screen';
import { READER_UNCHECKED } from '../lib/card-reader';
import { openOrderStore } from '../lib/order-store';
import { useOutboxContext } from '../lib/outbox-context';
import { useRegister } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { sessionFixture } from './session-fixture';
import { fetchStoreSettings } from '../lib/store-settings';
import { useReplicatedProducts } from '../lib/use-replicated-products';
import { capabilities, storeSettings } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';
import { confirmOfflineTake, keyIn, pickMethod, take, tenderBalance, tenderLegRows, tenderLegs } from './tender-pane';
import { setWindowWidth } from './window-width';

vi.mock('../lib/pos-connector', async (original) => (await import('./pos-connector-mock')).mockPosConnector(original));
vi.mock('expo-router', () => ({ usePathname: () => '/', Redirect: () => null, router: { setParams: vi.fn() }, Stack: { Screen: () => null } }));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
vi.mock('expo-localization', () => ({ getCalendars: () => [{ uses24hourClock: null }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: () => null }));
vi.mock('../lib/use-replicated-products', () => ({ useReplicatedProducts: vi.fn() }));
vi.mock('../lib/register-context', async (original) => ({
  ...await original<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/store-settings', async (original) => ({
  ...await original<typeof import('../lib/store-settings')>(), fetchStoreSettings: vi.fn(),
}));

const DESCRIPTION = 'The sale is held on this device and sent when the store is back. If the store refuses it, the sale appears under Needs attention in Orders.';
let store: Awaited<ReturnType<typeof openOrderStore>>;

function products(state: 'offline' | 'synced') {
  vi.mocked(useReplicatedProducts).mockReturnValue({ products: [{ id: 'shirt', title: 'Shirt', status: 'published',
    variants: [{ id: 'blue', title: 'Blue', sku: 'BLUE', prices: [{ amount: 12, currency_code: 'eur' }] }] }],
    state, error: null, lastSyncedAt: null, stockOverlay: undefined, lastStockCheckAt: null,
    reconcileStock: vi.fn(async () => {}), pullNotice: undefined, resumePull: vi.fn(), syncNow: vi.fn(), clearAndRefresh: vi.fn(), unlisted: undefined });
}

beforeEach(async () => {
  setWindowWidth(1280);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
  const session = { baseUrl: `https://offline-${crypto.randomUUID()}.test`, email: 'admin@store.test', token: 'jwt',
    capabilities: { orderCreate: 4, taxRounding: { granularity: 'per_order' as const, mode: 'half_away_from_zero' as const } } };
  vi.mocked(useSession).mockReturnValue(sessionFixture(session));
  capabilities.mockResolvedValue(session.capabilities);
  storeSettings.mockResolvedValue({ currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 250000 },
    pricingContext: { region_id: 'reg_eu', currency_code: 'eur', publishable_key: 'pk_1' } });
  vi.mocked(fetchStoreSettings).mockResolvedValue({ storeName: 'Test shop', currency: 'EUR',
    location: { id: 'loc', name: 'Main', countryCode: 'dk' } });
  vi.mocked(useRegister).mockReturnValue(openRegisterFixture());
  store = await openOrderStore(session.baseUrl);
  vi.mocked(useOutboxContext).mockReturnValue({ orders: store.orders, record: vi.fn(), state: { pending: 0, sending: false },
    recent: [], savesInFlight: 0, stuckCommandIds: [], flush: vi.fn(), requeue: vi.fn(), discard: vi.fn(), markAttentionHandled: vi.fn(), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn() });
});
afterEach(async () => {
  cleanup(); await store.close(); vi.unstubAllGlobals(); vi.resetAllMocks();
});

/** Shirt €12.00 + 25% tax: €15.00 to pay, at the tender with Cash picked. */
async function checkout(state: 'offline' | 'synced', phone = false) {
  products(state);
  const view = await act(async () => render(<><ProductsScreen /><PortalHost /></>));
  fireEvent.click(await screen.findByTestId('product-tile-Shirt'));
  if (phone) fireEvent.click(screen.getByRole('tab', { name: /^Cart, / }));
  await act(async () => { fireEvent.click(screen.getByTestId('cart-checkout')); });
  expect(tenderBalance()).toBe('€15.00');
  pickMethod('cash');
  return view;
}

async function takeAndAsk() {
  await act(async () => { take(); });
  return screen.findByTestId('tender-offline-confirm');
}

it('offline: cash and manual card say they will be sent later and a cash take asks first, taking nothing yet', async () => {
  await checkout('offline');
  for (const id of ['cash', 'external']) {
    const tile = within(screen.getByTestId(`tender-method-${id}`));
    expect(tile.getByText('Sent when back online')).toBeTruthy();
    expect(tile.getByText('Store may refuse')).toBeTruthy();
  }
  const dialog = await takeAndAsk();
  expect(dialog.textContent).toContain('Take €15.00 in Cash while offline?');
  expect(dialog.textContent).toContain(DESCRIPTION);
  expect(dialog.textContent).not.toContain(READER_UNCHECKED);
  expect(screen.getByTestId('tender-offline-confirm-confirm').textContent).toBe('Take €15.00 in Cash');
  expect(screen.getByTestId('tender-offline-confirm-cancel').textContent).toBe('Cancel');
  expect(tenderLegs()).toEqual([]);
  expect(tenderBalance()).toBe('€15.00');
}, 15000);

it('offline: a reader take needs a connection, without recording a leg or starting a collect', async () => {
  const reader = { id: 'tmr_front', label: 'Front counter', status: 'online', default: true };
  const requests = vi.fn(async (url: string) => url.includes('/tally/v1/terminal/readers')
    ? Response.json({ readers: [reader], defaultReader: reader.id, lockToDefault: false })
    : url.includes('/tally/v1/info') ? Response.json({ contracts: {}, pluginContract: 22, terminal: { provider: 'stripe', currency: ['eur'] } })
      : new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', requests);
  await checkout('offline');
  expect(await within(screen.getByTestId('tender-method-external')).findByText('Needs a connection')).toBeTruthy();
  pickMethod('external');
  await act(async () => { take(); });
  const notice = within(await screen.findByTestId('tender-offline-refused'));
  expect(notice.getByText('Needs a connection')).toBeTruthy();
  expect(notice.getByText('Card terminal payments need a connection to the store. Take another method, or wait until the till is back online.')).toBeTruthy();
  expect(screen.queryByTestId('tender-offline-confirm')).toBeNull();
  fireEvent.click(notice.getByRole('button', { name: 'OK' }));
  await waitFor(() => expect(screen.queryByTestId('tender-offline-refused')).toBeNull());
  expect(tenderLegs()).toEqual([]);
  expect(requests.mock.calls.some(([url]) => url.includes('/terminal/collect'))).toBe(false);
}, 15000);

it('offline: Cancel closes the question and takes nothing', async () => {
  await checkout('offline');
  await takeAndAsk();
  await act(async () => { fireEvent.click(screen.getByTestId('tender-offline-confirm-cancel')); });
  await waitFor(() => expect(screen.queryByTestId('tender-offline-confirm')).toBeNull());
  expect(tenderLegs()).toEqual([]);
  expect(tenderBalance()).toBe('€15.00');
  expect(screen.getByTestId('tender-complete')).toHaveProperty('disabled', true);
}, 15000);

it('offline: confirm takes the leg as an online take would', async () => {
  await checkout('offline');
  await takeAndAsk();
  await act(async () => { fireEvent.click(screen.getByTestId('tender-offline-confirm-confirm')); });
  await screen.findByRole('button', { name: 'New sale' });
  expect(screen.queryByTestId('tender-offline-confirm')).toBeNull();
  expect(vi.mocked(useOutboxContext().record).mock.calls[0][0].payments).toEqual([expect.objectContaining({ method: 'cash', amountMinor: 1500 })]);
  expect(vi.mocked(useOutboxContext().record).mock.calls[0][0].payments[0].reference).toBeUndefined();
}, 15000);

function remember(terminal: { provider: string; currency: string[] } | null) {
  localStorage.setItem('medusapos.store-terminal.' + useSession().session!.baseUrl,
    JSON.stringify({ contract: 22, terminal, readAt: Date.now() }));
}

it('offers only the reader card after an offline restart at a reader store', async () => {
  remember({ provider: 'stripe', currency: ['eur'] });
  await checkout('offline');
  expect(within(screen.getByTestId('tender-method-external')).getByText('Needs a connection')).toBeTruthy();
  pickMethod('external');
  const send = screen.getByRole('button', { name: /^Send .* to Card terminal$/ });
  expect(send.getAttribute('aria-disabled')).toBe('true');
  await act(async () => { fireEvent.click(send); });
  expect(screen.queryByRole('textbox', { name: 'Terminal reference' })).toBeNull();
  expect(screen.queryByTestId('tender-reader-unchecked')).toBeNull();
  expect(screen.queryByTestId('tender-offline-refused')).toBeNull();
  expect(tenderLegs()).toEqual([]);
  expect(useOutboxContext().record).not.toHaveBeenCalled();
});

it.each([['', 1280], ['A1B2', 390], ['💳'.repeat(120), 1280]] as const)(
  'marks a manual card with its reference %s at %ipx when the reader was not checked', async (reference, width) => {
    setWindowWidth(width);
    await checkout('offline', width === 390);
    expect(screen.getByTestId('tender-reader-unchecked').textContent).toBe(READER_UNCHECKED);
    pickMethod('external');
    if (reference) fireEvent.change(screen.getByLabelText('Terminal reference'), { target: { value: reference } });
    const dialog = await takeAndAsk();
    expect(within(dialog).getByText(`${DESCRIPTION} ${READER_UNCHECKED}`)).toBeTruthy();
    await confirmOfflineTake();
    await screen.findByRole('button', { name: 'New sale' });
    const recorded = vi.mocked(useOutboxContext().record).mock.calls[0][0].payments[0].reference;
    if (reference.startsWith('💳')) {
      expect(recorded).toBe(`No reader checked · ${'💳'.repeat(117)}`);
      expect(recorded).toHaveLength(254);
      expect(recorded).not.toMatch(/\p{Cs}/u);
    } else expect(recorded).toBe(reference ? `No reader checked · ${reference}` : 'No reader checked');
  });

it('takes a manual card without a warning or a mark with a fresh remembered off answer', async () => {
  remember(null);
  await checkout('offline');
  expect(screen.queryByTestId('tender-reader-unchecked')).toBeNull();
  pickMethod('external');
  expect((await takeAndAsk()).textContent).not.toContain(READER_UNCHECKED);
  await confirmOfflineTake();
  await screen.findByRole('button', { name: 'New sale' });
  expect(vi.mocked(useOutboxContext().record).mock.calls[0][0].payments[0].reference).toBeUndefined();
});

it.each([false, true])('asks for the terminal when the store comes back until this run has an answer (remembered: %s)', async (remembered) => {
  if (remembered) remember(null);
  const view = await checkout('offline');
  if (remembered) expect(screen.queryByTestId('tender-reader-unchecked')).toBeNull();
  else expect(screen.getByTestId('tender-reader-unchecked')).toBeTruthy();
  const requests = vi.fn(async (url: string) => url.endsWith('/tally/v1/info')
    ? Response.json({ contracts: {}, pluginContract: 22 }) : new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', requests);
  for (const state of ['synced', 'offline', 'synced'] as const) {
    products(state);
    await act(async () => view.rerender(<><ProductsScreen /><PortalHost /></>));
    expect(requests.mock.calls.filter(([url]) => url.endsWith('/tally/v1/info'))).toHaveLength(1);
    expect(screen.queryByTestId('tender-reader-unchecked')).toBeNull();
  }
});

it('online: a manual card taken before /info answers records No reader checked with no question', async () => {
  vi.stubGlobal('fetch', vi.fn((url: string) => url.endsWith('/tally/v1/info')
    ? new Promise<Response>(() => {}) : Promise.resolve(new Response(null, { status: 404 }))));
  await checkout('synced');
  expect(screen.getByTestId('tender-reader-unchecked').textContent).toBe(READER_UNCHECKED);
  pickMethod('external');
  await act(async () => { take(); });
  expect(screen.queryByTestId('tender-offline-confirm')).toBeNull();
  await screen.findByRole('button', { name: 'New sale' });
  expect(vi.mocked(useOutboxContext().record).mock.calls[0][0].payments[0]).toMatchObject({ method: 'external', reference: 'No reader checked' });
});

it('online: no Offline marks, and a take records the leg with no question', async () => {
  await checkout('synced');
  expect(screen.queryByTestId('tender-method-cash-offline')).toBeNull();
  expect(screen.queryByTestId('tender-method-external-offline')).toBeNull();
  await act(async () => { take(); });
  await screen.findByRole('button', { name: 'New sale' });
  expect(vi.mocked(useOutboxContext().record).mock.calls[0][0].payments).toEqual([expect.objectContaining({ method: 'cash', amountMinor: 1500 })]);
  expect(screen.queryByTestId('tender-offline-confirm')).toBeNull();
}, 15000);

it.each([
  ['offline', 1280], ['synced', 1280], ['offline', 390], ['synced', 390],
] as const)('marks the taken leg Recorded offline only for an offline take (%s at %ipx)', async (state, width) => {
  setWindowWidth(width);
  await checkout(state, width === 390);
  keyIn('5.00');
  await act(async () => { take(); });
  if (state === 'offline') await confirmOfflineTake();
  await waitFor(() => expect(tenderLegRows()).toHaveLength(1));
  if (state === 'offline') expect(screen.getByTestId(`${tenderLegRows()[0].dataset.testid}-note`).textContent).toBe('Recorded offline');
  else expect(screen.queryByTestId(/^tender-leg-.*-note$/)).toBeNull();
});
