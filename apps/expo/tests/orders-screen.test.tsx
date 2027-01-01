// @vitest-environment jsdom
// @ts-expect-error no @types/react-dom in this Expo/React Native app
import { createPortal } from 'react-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { router } from 'expo-router';
import { orderReference } from '@tallyui/components';
import { PortalHost } from '@tallyui/primitives';
import { formatMoney } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, ScanHubProvider, useScanHub, type PosOrder } from '@tallyui/pos';
import { playScanTone } from '../lib/scan-beep';
import { DEFAULT_SCANNER_SETTINGS, saveScannerSettings } from '../lib/scanner-settings';
import { saveSession } from '../lib/session';
import { SessionProvider } from '../lib/session-context';
import { useOutboxContext } from '../lib/outbox-context';
import { useOutstandingSales } from '../lib/outstanding-sales';
import { registerTillReopen, tillReopenText } from '../lib/till-reopen';
import { formatOrderDate, formatShortDay } from '../lib/format-date';
import OrdersScreen, { ORDERS_NO_MATCH_TEXT } from '../components/orders-screen';
import { AppFrame, useFrameAccountPublisher } from '../components/app-frame';
import { orderPillIcon } from '../components/filter-chip-icons';
import { OrdersTable } from '../components/orders-table';
import { setWindowWidth } from './window-width';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/scan-beep', () => ({ playScanTone: vi.fn(), vibrateScanFailure: vi.fn() }));
vi.mock('expo-router', () => ({
  Redirect: ({ href }: { href: string }) => <span>redirect:{href}</span>,
  router: { replace: vi.fn(), push: vi.fn(), dismissTo: vi.fn(), setParams: vi.fn() }, usePathname: () => '/orders',
  useLocalSearchParams: () => ({}),
  Stack: { Screen: ({ options }: { options: { title?: string; headerShown?: boolean; headerLeft?: () => ReactNode; headerRight?: () => ReactNode } }) =>
    <><div data-testid="header-left" data-header-shown={String(options.headerShown)} data-title={options.title}>
      {options.headerLeft?.()}</div>
      {/* The stack draws headerRight only when the header shows, outside the screen's main landmark. */}
      {createPortal(<div data-testid="header-right">{options.headerShown && options.headerRight?.()}</div>, document.body)}</> },
}));

function AccountPublisher({ open }: { open: () => void }) {
  useFrameAccountPublisher({ displayName: 'Dana Cole', initials: 'DC', open });
  return null;
}
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: vi.fn(), useOutboxOrders: vi.fn(() => null) }));
vi.mock('../lib/outstanding-sales', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/outstanding-sales')>(), useOutstandingSales: vi.fn(),
}));
vi.mock('expo-linking', () => ({ openURL: vi.fn().mockResolvedValue(true) }));
// By default the store is out of reach, so Orders shows this till's own sales, which these tests pin; the store-wide
// list is orders-store-wide.test.tsx.
const listOrders = vi.hoisted(() => vi.fn());
vi.mock('../lib/pos-connector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/pos-connector')>();
  const { CustomerServiceError } = await import('@tallyui/core');
  listOrders.mockImplementation(() => Promise.reject(new CustomerServiceError('network', 'offline')));
  return { ...actual, createPosConnector: () => ({ ...actual.createPosConnector(), listOrders }) };
});

const emptyText = 'No orders yet';

type Fiber = { type: unknown; memoizedProps?: { className?: string; contentContainerClassName?: string }; return: Fiber | null; alternate: Fiber | null };
function classes(node: Element, prop: 'className' | 'contentContainerClassName' = 'className') {
  const keys = Object.keys(node);
  const host = (node as unknown as Record<string, Fiber>)[keys.find((name) => name.startsWith('__reactFiber$'))!];
  const props = (node as unknown as Record<string, unknown>)[keys.find((name) => name.startsWith('__reactProps$'))!];
  const current = host.alternate && host.alternate.memoizedProps === props ? host.alternate : host;
  for (let fiber = current.return; fiber && typeof fiber.type !== 'string'; fiber = fiber.return) {
    const value = fiber.memoizedProps?.[prop];
    if (value) return value.split(/\s+/);
  }
  return [];
}

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  saveSession(localStorage, { baseUrl: 'https://store.test', email: 'admin@store.test', token: 'token' });
  vi.mocked(useOutstandingSales).mockReturnValue([]);
  vi.mocked(useOutboxContext).mockReturnValue({
    orders: null, state: { pending: 0, sending: false }, recent: [], savesInFlight: 0, stuckCommandIds: [],
    record: vi.fn().mockResolvedValue(undefined), flush: vi.fn().mockResolvedValue(undefined),
    requeue: vi.fn().mockResolvedValue(0), discard: vi.fn(), markAttentionHandled: vi.fn().mockResolvedValue(true), cancelOnStore: vi.fn(), payRestOnStore: vi.fn(), reverseOnStore: vi.fn(), correctTender: vi.fn(), checkTenderCorrection: vi.fn(), askPaymentOutcomes: vi.fn().mockResolvedValue(undefined), isStored: vi.fn().mockResolvedValue(false),
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

async function mount() {
  render(<SessionProvider><OrdersScreen /></SessionProvider>);
  await act(async () => {});
}

describe('a barcode scan (Orders)', () => {
  const scanner = { ...DEFAULT_SCANNER_SETTINGS, prefix: '#', suffix: '!', playSound: true };
  const box = () => screen.getByTestId('orders-search') as HTMLInputElement;
  const typeInBox = (raw: string, gapMs: number) => {
    let time = 1_000;
    box().focus();
    for (const key of raw) {
      vi.setSystemTime(time); time += gapMs;
      fireEvent.keyDown(box(), { key });
      fireEvent.change(box(), { target: { value: box().value + key } });
    }
    vi.setSystemTime(time);
    fireEvent.keyDown(box(), { key: 'Enter' });
  };
  const scanOnBody = (raw: string) => {
    let time = 1_000;
    for (const key of [...raw, 'Enter']) {
      vi.setSystemTime(time); time += 10;
      fireEvent.keyDown(document.body, { key });
    }
    act(() => { vi.advanceTimersByTime(150); });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    saveScannerSettings(localStorage, 'https://store.test', scanner);
  });
  afterEach(() => vi.useRealTimers());

  it('typed into Search Orders puts the bare code in the box and beeps', async () => {
    await mount();
    typeInBox('#1042!', 10);
    expect(box().value).toBe('1042');
    expect(vi.mocked(playScanTone).mock.calls).toEqual([[scanner.soundTheme, 'success', scanner.soundVolume]]);
  });

  it('warns on a short wedge scan without replacing Search Orders or beeping', async () => {
    await mount();
    fireEvent.change(box(), { target: { value: '1042' } });
    scanOnBody('#12!');
    expect(screen.getByText('Barcode scanned: 12')).toBeTruthy();
    expect(screen.getByText('Barcode must be at least 3 characters long')).toBeTruthy();
    expect(box().value).toBe('1042');
    expect(playScanTone).not.toHaveBeenCalled();
  });

  it('with nothing focused fills Search Orders the same way', async () => {
    await mount();
    scanOnBody('#1042!');
    expect(box().value).toBe('1042');
    expect(vi.mocked(playScanTone).mock.calls).toEqual([[scanner.soundTheme, 'success', scanner.soundVolume]]);
  });

  it('a directly connected scanner fills Search Orders', async () => {
    const hub: { current?: ReturnType<typeof useScanHub> } = {};
    function HubProbe() { hub.current = useScanHub(); return null; }
    render(<SessionProvider><ScanHubProvider profiles={{ read: async () => [], save: async () => {} }}
      settings={scanner}><HubProbe /><OrdersScreen /></ScanHubProvider></SessionProvider>);
    await act(async () => {});
    act(() => { hub.current!.emit({ code: '1042', source: { kind: 'hid-pos' }, timestamp: Date.now() }); });
    expect(box().value).toBe('1042');
  });

  it.each(['wedge', 'device'])('ignores a %s scan until the order sheet closes', async (source) => {
    setWindowWidth(1024, 768);
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 1200 });
    const order: PosOrder = { ...finalizeOrder(builder.getSnapshot()), syncStatus: 'applied' };
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [order] });
    const hub: { current?: ReturnType<typeof useScanHub> } = {};
    function HubProbe() { hub.current = useScanHub(); return null; }
    render(<SessionProvider><ScanHubProvider profiles={{ read: async () => [], save: async () => {} }}
      settings={scanner}><HubProbe /><OrdersScreen /><PortalHost /></ScanHubProvider></SessionProvider>);
    await act(async () => {});
    const scan = () => source === 'wedge' ? scanOnBody('#1042!') :
      act(() => { hub.current!.emit({ code: '1042', source: { kind: 'hid-pos' }, timestamp: Date.now() }); });
    fireEvent.change(box(), { target: { value: 'blue' } });
    fireEvent.click(screen.getByRole('button', { name: `Open order ${orderReference(order)}` }));
    expect(screen.getByTestId('order-detail-sheet')).toBeTruthy();
    scan();
    expect(box().value).toBe('blue');
    expect(playScanTone).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('order-detail-close'));
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
    scan();
    expect(box().value).toBe('1042');
    expect(playScanTone).toHaveBeenCalledOnce();
  });

  it('no beep while Play a sound on scan is off', async () => {
    saveScannerSettings(localStorage, 'https://store.test', { ...scanner, playSound: false });
    await mount();
    typeInBox('#1042!', 10);
    expect(box().value).toBe('1042');
    expect(playScanTone).not.toHaveBeenCalled();
  });

  it('slow typing stays as typed, with no beep', async () => {
    await mount();
    typeInBox('1042', 200);
    expect(box().value).toBe('1042');
    expect(playScanTone).not.toHaveBeenCalled();
  });
});

describe('OrdersScreen', () => {
  it('supplies a glyph for every order pill except register', () => {
    for (const pill of ['status', 'paymentMethod', 'customer', 'cashier', 'store', 'date'] as const) {
      expect(orderPillIcon(pill)).not.toBeNull();
    }
    expect(orderPillIcon('register')).toBeNull();
  });

  it('shows TallyUI\'s single empty state when the till has no sales (#195, TallyUI 3.0.2)', async () => {
    await mount();
    expect(screen.getAllByText(emptyText)).toHaveLength(1);
    expect(screen.queryByText('No sales on this till yet. Completed sales show here.')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Send feedback' })).toBeNull();
  });

  it('hides the empty state once there is a sale (#195)', async () => {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: 'shirt', variantId: 'blue', name: 'Blue shirt', unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 1200 });
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent: [finalizeOrder(builder.getSnapshot())] });
    await mount();
    expect(screen.queryByText(emptyText)).toBeNull();
  });

  it('on a phone the header has one control, the frame\'s Menu, whose drawer goes back to the sale (#195)', () => {
    setWindowWidth(390, 844);
    render(<SessionProvider><AppFrame signedIn><OrdersScreen /></AppFrame></SessionProvider>);
    const menu = screen.getByTestId('frame-menu');
    expect(screen.getByTestId('header-left').dataset.headerShown).toBe('true');
    expect(screen.getByTestId('header-left').contains(menu)).toBe(true);
    expect(within(screen.getByTestId('header-left')).getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Products' })).toBeNull();
    fireEvent.click(menu);
    fireEvent.click(within(screen.getByTestId('nav-drawer')).getByTestId('nav-item-sale'));
    expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('on a wide window the header has no back control; the rail stands in for it', () => {
    setWindowWidth(1440, 900);
    render(<SessionProvider><AppFrame signedIn><OrdersScreen /></AppFrame></SessionProvider>);
    expect(screen.getByTestId('header-left').childElementCount).toBe(0);
    expect(screen.getByTestId('nav-rail')).toBeTruthy();
    // v2's Orders has no title bar on a wide window; the screen is the named main landmark instead.
    expect(screen.getByTestId('header-left').dataset.headerShown).toBe('false');
    expect(screen.getByTestId('header-left').dataset.title).toBe('Orders');
    expect(screen.getByRole('main', { name: 'Orders' }).contains(screen.getByTestId('orders-search'))).toBe(true);
  });
  it('the account avatar ends the search row on a wide window and is the header\'s right button on a phone (row 14a)', () => {
    const open = vi.fn();
    const mountFramed = () => render(<SessionProvider><AppFrame signedIn><AccountPublisher open={open} /><OrdersScreen /></AppFrame></SessionProvider>);
    setWindowWidth(1440, 900);
    const { unmount } = mountFramed();
    const avatar = screen.getByTestId('area-user-menu');
    expect(screen.getByRole('main', { name: 'Orders' }).contains(avatar)).toBe(true);
    expect(avatar.parentElement!.contains(screen.getByTestId('orders-search'))).toBe(true);
    expect(avatar.parentElement!.lastElementChild).toBe(avatar);
    fireEvent.click(avatar);
    expect(open).toHaveBeenCalledOnce();
    unmount();
    setWindowWidth(390, 844);
    mountFramed();
    const phoneAvatar = screen.getByTestId('area-user-menu');
    expect(screen.getByRole('main', { name: 'Orders' }).contains(phoneAvatar)).toBe(false);
    expect(screen.getByTestId('header-right').contains(phoneAvatar)).toBe(true);
  });

});

describe('order detail (row 10)', () => {
  beforeEach(() => { setWindowWidth(1024, 768); });
  function sale(name: string, syncStatus: PosOrder['syncStatus'], extra: Partial<PosOrder> = {}): PosOrder {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: name, variantId: name, name, unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 1200 });
    return { ...finalizeOrder(builder.getSnapshot()), syncStatus, ...extra };
  }
  function withSales(...recent: PosOrder[]) {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent });
  }
  // The app's root layout holds the PortalHost the sheet renders into.
  async function mount() {
    render(<SessionProvider><OrdersScreen /><PortalHost /></SessionProvider>);
    await act(async () => {});
  }

  it('Open shows the sale in TallyUI\'s OrderDetail sheet, and Close removes it', async () => {
    const order = sale('Blue shirt', 'applied');
    withSales(order);
    await mount();
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `Open order ${orderReference(order)}` }));
    const sheet = within(await screen.findByTestId('order-detail-sheet'));
    expect(sheet.getAllByText(`Order ${orderReference(order)}`).length).toBeGreaterThan(0);
    expect(sheet.getByText('Completed')).toBeTruthy();
    const line = within(sheet.getByTestId('order-detail-line-0'));
    expect(line.getByText('Blue shirt')).toBeTruthy();
    expect(line.getByText('1')).toBeTruthy();
    expect(within(sheet.getByTestId('order-detail-customer')).getByText('Guest')).toBeTruthy();
    expect(sheet.getByText('Cash')).toBeTruthy();
    expect(sheet.getAllByText(formatMoney({ amount: order.totalMinor, currency: 'EUR' })!).length).toBeGreaterThan(0);
    fireEvent.click(sheet.getByTestId('order-detail-close'));
    await waitFor(() => expect(screen.queryByTestId('order-detail-sheet')).toBeNull());
  });

  it('switches from the sale detail to its JSON record', async () => {
    const order = sale('Blue shirt', 'applied');
    withSales(order);
    await mount();
    fireEvent.click(screen.getByRole('button', { name: `Open order ${orderReference(order)}` }));
    const sheet = within(await screen.findByTestId('order-detail-sheet'));
    expect(sheet.getByTestId('order-detail-tab-view')).toBeTruthy();
    expect(classes(sheet.getByTestId('order-detail-tab-view'))).toContain('border-primary');
    expect(classes(sheet.getByTestId('order-detail-tab-json'))).toContain('border-transparent');
    const line = within(sheet.getByTestId('order-detail-line-0'));
    expect(line.getByText('Blue shirt')).toBeTruthy();
    expect(line.getByText('1')).toBeTruthy();
    fireEvent.click(sheet.getByTestId('order-detail-tab-json'));
    expect(classes(sheet.getByTestId('order-detail-tab-view'))).toContain('border-transparent');
    expect(classes(sheet.getByTestId('order-detail-tab-json'))).toContain('border-primary');
    expect(sheet.getByTestId('order-detail-json-toggle-root')).toBeTruthy();
    fireEvent.click(sheet.getByTestId('order-detail-json-mode'));
    const record = JSON.parse(sheet.getByTestId('order-detail-json-raw').textContent!);
    expect(record.id).toBe(order.id);
    expect(record.lines[0].name).toBe(order.lines[0].name);
    expect(sheet.queryByTestId('order-detail-line-0')).toBeNull();
    expect(sheet.getByText(`Order ${orderReference(order)}`).closest('[role="tabpanel"]')).toBeNull();
  });

  it('reopens on View after closing the JSON tab', async () => {
    const order = sale('Blue shirt', 'applied');
    withSales(order);
    await mount();
    const name = `Open order ${orderReference(order)}`;
    fireEvent.click(screen.getByRole('button', { name }));
    fireEvent.click(await screen.findByTestId('order-detail-tab-json'));
    expect(screen.getByTestId('order-detail-json')).toBeTruthy();
    fireEvent.click(screen.getByTestId('order-detail-dismiss'));
    await waitFor(() => expect(screen.queryByTestId('order-detail-sheet')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name }));
    const sheet = within(await screen.findByTestId('order-detail-sheet'));
    const line = within(sheet.getByTestId('order-detail-line-0'));
    expect(line.getByText('Blue shirt')).toBeTruthy();
    expect(line.getByText('1')).toBeTruthy();
    expect(sheet.queryByTestId('order-detail-json')).toBeNull();
  });

  it('shows Pending for an unsynced sale and Cancelled for a refused one', async () => {
    const pending = sale('Blue shirt', 'pending');
    const rejected = sale('Red hat', 'rejected', { error: { code: 'platform_error', message: 'Refused' } });
    withSales(pending, rejected);
    await mount();
    fireEvent.click(within(screen.getByTestId(`orders-row-${pending.id}`)).getByRole('button', { name: `Open order ${orderReference(pending)}` }));
    expect(within(await screen.findByTestId('order-detail-sheet')).getByText('Pending')).toBeTruthy();
    fireEvent.click(screen.getByTestId('order-detail-close'));
    await waitFor(() => expect(screen.queryByTestId('order-detail-sheet')).toBeNull());
    fireEvent.click(within(screen.getByTestId(`orders-row-${rejected.id}`)).getByRole('button', { name: `Open order ${orderReference(rejected)}` }));
    expect(within(await screen.findByTestId('order-detail-sheet')).getByText('Cancelled')).toBeTruthy();
  });

  it('keeps Retry under Needs attention for a refused sale it can requeue', async () => {
    const rejected = sale('Blue shirt', 'rejected', { error: { code: 'platform_error', message: 'Refused' } });
    withSales(rejected);
    await mount();
    expect(screen.getByTestId('orders-attention-title').textContent).toBe('1 sale needs attention');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(useOutboxContext().requeue).toHaveBeenCalledExactlyOnceWith([rejected.id]);
  });

  describe('till reopen', () => {
    const reopen = vi.fn(), resume = vi.fn();
    let unregister: () => void;
    beforeEach(() => { unregister = registerTillReopen({ reopen, resume }); });
    afterEach(() => unregister());
    async function attention(code: string, extra?: Partial<PosOrder>) {
      const order = sale('Shirt', 'rejected', { error: { code, message: 'Refused' }, ...extra });
      withSales(order);
      await mount();
      return { order, row: `orders-attention-row-${order.id}` };
    }
    it('reopens an unknown_variant sale without Retry and navigates to Sale', async () => {
      const { order, row } = await attention('unknown_variant');
      expect(screen.queryByTestId(`${row}-retry`)).toBeNull();
      await act(async () => { fireEvent.click(screen.getByTestId(`${row}-reopen`)); });
      expect(reopen).toHaveBeenCalledExactlyOnceWith(order, undefined);
      expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
    });
    it('offers reopen without the coupon with the amount to collect', async () => {
      reopen.mockRejectedValueOnce({ reason: 'coupon_carry_inexact', toCollectMinor: 250 });
      const { row } = await attention('total_mismatch');
      await act(async () => { fireEvent.click(screen.getByTestId(`${row}-reopen`)); });
      expect(screen.getByTestId(`${row}-reopen-without-coupon`).textContent).toBe('Reopen without the coupon: €2.50 to collect');
      expect(router.dismissTo).not.toHaveBeenCalled();
    });
    it('offers reopen without the coupon with the amount to give back when that makes the sale cheaper', async () => {
      reopen.mockRejectedValueOnce({ reason: 'coupon_carry_inexact', toCollectMinor: 0, toGiveBackMinor: 100 });
      const { row } = await attention('total_mismatch');
      await act(async () => { fireEvent.click(screen.getByTestId(`${row}-reopen`)); });
      expect(screen.getByTestId(`${row}-reopen-without-coupon`).textContent).toBe('Reopen without the coupon: €1.00 to give back');
    });
    it.each(['unknown_variant', 'coupon_invalid'])('%s with a coupon offers only the explicit drop', async (code) => {
      const { order, row } = await attention(code, { coupons: [{ code: 'ten', couponId: '1', discountMinor: 120, discountTaxMinor: 0 }] });
      expect(screen.queryByTestId(`${row}-reopen`)).toBeNull();
      const drop = screen.getByTestId(`${row}-reopen-without-coupon`);
      expect(drop.textContent).toBe('Reopen without the coupon');
      await act(async () => { fireEvent.click(drop); });
      expect(reopen).toHaveBeenCalledExactlyOnceWith(order, { withoutCoupons: true });
    });
    it('resumes a reopened sale, showing any switch refusal on its row', async () => {
      const { row, order } = await attention('unknown_variant', { reopenedAt: new Date().toISOString() });
      expect(screen.getByTestId(`${row}-reopened`).textContent).toBe('Reopened as a parked sale.');
      expect(screen.getByTestId(`${row}-handled`)).toBeTruthy();
      resume.mockRejectedValueOnce({ reason: 'switch_refused', message: 'Finish the current sale first.' });
      await act(async () => { fireEvent.click(screen.getByTestId(`${row}-resume`)); });
      expect(screen.getByTestId(`${row}-reopen-error`).textContent).toBe('Finish the current sale first.');
      expect(screen.getByTestId(`${row}-handled`)).toBeTruthy();
      await act(async () => { fireEvent.click(screen.getByTestId(`${row}-resume`)); });
      expect(resume).toHaveBeenLastCalledWith(order.id);
      expect(router.dismissTo).toHaveBeenCalledExactlyOnceWith('/');
    });
    it('shows the inexact-carry refusal with Handled when no amount to collect comes back', async () => {
      reopen.mockRejectedValueOnce({ reason: 'coupon_carry_inexact' });
      const { row } = await attention('unknown_variant');
      await act(async () => { fireEvent.click(screen.getByTestId(`${row}-reopen`)); });
      expect(screen.getByTestId(`${row}-reopen-error`).textContent).toBe(tillReopenText({ reason: 'coupon_carry_inexact' }));
      expect(screen.queryByTestId(`${row}-reopen-without-coupon`)).toBeNull();
      expect(screen.getByTestId(`${row}-handled`)).toBeTruthy();
    });
    it('shows the refusal sentence when reopen fails', async () => {
      const { row } = await attention('unknown_variant');
      reopen.mockRejectedValueOnce({ reason: 'not_found' });
      await act(async () => { fireEvent.click(screen.getByTestId(`${row}-reopen`)); });
      expect(screen.getByTestId(`${row}-reopen-error`).textContent).toBe('This sale is no longer on this device.');
    });
    it.each([
      { reason: 'not_found' },
      { reason: 'store_order' },
      { reason: 'not_rejected' },
      { reason: 'code_not_reopenable' },
      { reason: 'paid_back' },
      { reason: 'already_replaced' },
      { reason: 'session_closed' },
      { reason: 'carried_draft_exists' },
      { reason: 'coupon_carry_inexact', toCollectMinor: 250 },
      { reason: 'not_ready' },
      { reason: 'checking_catalogue' },
      { reason: 'catalogue_unchecked' },
      { reason: 'switch_refused', message: 'Finish the current sale first.' },
    ] as const)('keeps Handled on the row when reopen fails with $reason', async (failure) => {
      reopen.mockRejectedValueOnce(failure);
      const { order, row } = await attention('unknown_variant');
      await act(async () => { fireEvent.click(screen.getByTestId(`${row}-reopen`)); });
      if (failure.reason === 'coupon_carry_inexact') {
        expect(screen.getByTestId(`${row}-reopen-without-coupon`).textContent).toBe('Reopen without the coupon: €2.50 to collect');
      } else {
        expect(screen.getByTestId(`${row}-reopen-error`).textContent).toBe(tillReopenText(failure));
      }
      const handled = screen.getByTestId(`${row}-handled`);
      expect(handled).toBeTruthy();
      await act(async () => { fireEvent.click(handled); });
      expect(useOutboxContext().markAttentionHandled).toHaveBeenCalledExactlyOnceWith(order.id);
    });
  });

  it('a search hides the other sale\'s row and an open sheet for a hidden sale stays open', async () => {
    const blue = sale('Blue shirt', 'applied');
    const red = sale('Red hat', 'applied');
    withSales(blue, red);
    await mount();
    fireEvent.click(within(screen.getByTestId(`orders-row-${red.id}`)).getByRole('button', { name: `Open order ${orderReference(red)}` }));
    expect(await screen.findByTestId('order-detail-sheet')).toBeTruthy();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'blue' } });
    expect(screen.getByTestId(`orders-row-${blue.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`orders-row-${red.id}`)).toBeNull();
    const line = within(within(screen.getByTestId('order-detail-sheet')).getByTestId('order-detail-line-0'));
    expect(line.getByText('Red hat')).toBeTruthy();
    expect(line.getByText('1')).toBeTruthy();
  });
});

describe('orders table (row 10.1)', () => {
  function sale(name: string, syncStatus: PosOrder['syncStatus'], extra: Partial<PosOrder> = {}): PosOrder {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: name, variantId: name, name, unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 1200 });
    return { ...finalizeOrder(builder.getSnapshot()), syncStatus, ...extra };
  }
  function withSales(...recent: PosOrder[]) {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent });
  }
  async function mount() {
    render(<SessionProvider><OrdersScreen /><PortalHost /></SessionProvider>);
    await act(async () => {});
  }
  const sold = () => sale('Blue shirt', 'applied', { cashierRef: 'ann@store.test', customer: { id: 'c1', name: 'Ada Lovelace' } });
  const openButton = (table: string, order: PosOrder) =>
    within(screen.getByTestId(`${table}-row-${order.id}`)).getByRole('button', { name: `Open order ${orderReference(order)}` });
  const refusal = "The online store refused this sale. Ask the store owner to look at the till's sync log.";
  // These are the table's tests; below 600 px Orders draws phone rows (row 10.5, below).
  beforeEach(() => { setWindowWidth(1024, 768); });

  it('shows glyphs on the Medusa status, customer and date pills', async () => {
    withSales(sold());
    await mount();
    const bar = within(screen.getByTestId('orders-filter-bar'));
    for (const pill of ['status', 'customer', 'date']) expect(bar.getByTestId(`pill-icon-${pill}`)).toBeTruthy();
  });

  it('a synced sale is only in the table, with v2\'s columns, its own words, and no notices or Retry', async () => {
    const order = sold();
    withSales(order);
    await mount();
    const table = within(screen.getByTestId('orders-table'));
    for (const label of ['Status', 'Order Number', 'Customer', 'Date Created', 'Cashier', 'Payment Method', 'Total']) {
      expect(table.getByText(label, { exact: true })).toBeTruthy();
    }
    const cell = (name: string) => screen.getByTestId(`orders-row-${order.id}-${name}`).textContent;
    expect(cell('status')).toBe('Completed');
    expect(cell('number')).toBe(orderReference(order));
    expect(cell('customer')).toBe('Ada Lovelace');
    expect(cell('date')).toBe(formatOrderDate(order.createdAt));
    expect(cell('cashier')).toBe('ann@store.test');
    expect(cell('payment')).toBe('Cash');
    expect(cell('total')).toBe(formatMoney({ amount: order.totalMinor, currency: 'EUR' }));
    expect(screen.queryByTestId('orders-attention-title')).toBeNull();
    expect(screen.queryByTestId('orders-attention')).toBeNull();
    expect(screen.queryByTestId(`orders-row-${order.id}-notices`)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('the date cell shows Today or a short weekday date and the short time without seconds', async () => {
    const today = sale('Blue shirt', 'applied', { createdAt: new Date().toISOString() });
    const older = sale('Red hat', 'applied', { createdAt: new Date(2025, 0, 15, 10, 30).toISOString() });
    withSales(today, older);
    await mount();
    const date = (order: PosOrder) => screen.getByTestId(`orders-row-${order.id}-date`).textContent ?? '';
    expect(date(today)).toMatch(/^Today · /);
    expect(date(older)).not.toMatch(/^Today/);
    expect(date(older)).toBe(formatOrderDate(older.createdAt));
    for (const order of [today, older]) expect(date(order)).not.toMatch(/\d:\d\d:\d\d/);
  });

  it('shows the remembered cashier in the row and its open sheet', async () => {
    localStorage.setItem('medusapos.cashiers.https://store.test', JSON.stringify({ 'ann@store.test': 'Ann Archer' }));
    const order = sold();
    withSales(order);
    await mount();
    expect(screen.getByTestId(`orders-row-${order.id}-cashier`).textContent).toBe('Ann Archer');
    fireEvent.click(openButton('orders', order));
    expect((await screen.findByTestId('order-detail-meta')).textContent).toMatch(/ · Ann Archer · $/);
  });

  it('names the signed-in cashier from the session when nothing is stored', async () => {
    saveSession(localStorage, { baseUrl: 'https://store.test', email: 'ann@store.test', name: 'Ann Archer', token: 'token' });
    const order = sold();
    withSales(order);
    await mount();
    expect(screen.getByTestId(`orders-row-${order.id}-cashier`).textContent).toBe('Ann Archer');
    fireEvent.click(openButton('orders', order));
    expect((await screen.findByTestId('order-detail-meta')).textContent).toMatch(/ · Ann Archer · $/);
  });

  it("the signed-in cashier's current name wins over a stored one", async () => {
    localStorage.setItem('medusapos.cashiers.https://store.test', JSON.stringify({ 'ann@store.test': 'Old Name' }));
    saveSession(localStorage, { baseUrl: 'https://store.test', email: 'ann@store.test', name: 'Ann Archer', token: 'token' });
    const order = sold();
    withSales(order);
    await mount();
    expect(screen.getByTestId(`orders-row-${order.id}-cashier`).textContent).toBe('Ann Archer');
  });

  it('names the cashier in the Needs attention table too', async () => {
    localStorage.setItem('medusapos.cashiers.https://store.test', JSON.stringify({ 'ann@store.test': 'Ann Archer' }));
    const refused = sale('Red hat', 'rejected', { cashierRef: 'ann@store.test', error: { code: 'platform_error', message: 'Refused' } });
    withSales(refused);
    await mount();
    const attention = within(screen.getByTestId('orders-attention'));
    expect(attention.getByTestId(`orders-attention-row-${refused.id}-cashier`).textContent).toBe('Ann Archer');
  });

  it('pressing a row opens the sale\'s detail sheet', async () => {
    const order = sold();
    withSales(order);
    await mount();
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
    fireEvent.click(openButton('orders', order));
    const sheet = within(await screen.findByTestId('order-detail-sheet'));
    expect(sheet.getAllByText(`Order ${orderReference(order)}`).length).toBeGreaterThan(0);
  });

  it('a refused sale is under attention with OrderSyncNotices\' refusal and Retry, which requeues once on a double press', async () => {
    const refused = sale('Red hat', 'rejected', { error: { code: 'platform_error', message: 'Refused' } });
    const applied = sale('Blue shirt', 'applied');
    withSales(refused, applied);
    let resolve: (count: number) => void = () => {};
    const requeue = vi.fn(() => new Promise<number>((done) => { resolve = done; }));
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), requeue });
    await mount();
    const attention = within(screen.getByTestId('orders-attention'));
    expect(attention.getByTestId(`orders-attention-row-${refused.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`orders-attention-row-${applied.id}`)).toBeNull();
    expect(within(screen.getByTestId('orders-table')).getByTestId(`orders-row-${refused.id}`)).toBeTruthy();
    expect(within(screen.getByTestId('orders-table')).getByTestId(`orders-row-${applied.id}`)).toBeTruthy();
    const notices = within(attention.getByTestId(`orders-attention-row-${refused.id}-notices`));
    expect(notices.getByText(refusal)).toBeTruthy();
    // The notices are the attention table's alone: the all-orders table repeats neither the refusal nor Retry.
    expect(screen.getAllByText(refusal)).toHaveLength(1);
    expect(screen.queryByTestId(`orders-row-${refused.id}-notices`)).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
    const retry = notices.getByRole('button', { name: 'Retry' });
    await act(async () => { fireEvent.click(retry); });
    await act(async () => { fireEvent.click(retry); });
    expect(requeue).toHaveBeenCalledExactlyOnceWith([refused.id]);
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
    await act(async () => { resolve(1); });
  });

  it('opens an older refused sale from its attention row and keeps it out of the plain rows', async () => {
    const refused = sale('Red hat', 'rejected', { error: { code: 'platform_error', message: 'Refused' } });
    const recent = sold();
    withSales(recent);
    vi.mocked(useOutstandingSales).mockReturnValue([refused]);
    await mount();
    expect(within(screen.getByTestId(`orders-attention-row-${refused.id}-notices`)).getByText(refusal)).toBeTruthy();
    expect(screen.getByTestId(`orders-row-${recent.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`orders-row-${refused.id}`)).toBeNull();
    fireEvent.click(openButton('orders-attention', refused));
    const sheet = within(await screen.findByTestId('order-detail-sheet'));
    expect(sheet.getAllByText(`Order ${orderReference(refused)}`).length).toBeGreaterThan(0);
  });

  it('leaves a refused sale out of attention when its successor is among the outstanding sales', async () => {
    const refused = sale('Red hat', 'rejected');
    withSales(refused);
    vi.mocked(useOutstandingSales).mockReturnValue([refused, sale('Red hat', 'applied', { saleId: refused.id })]);
    await mount();
    expect(screen.queryByTestId('orders-attention')).toBeNull();
  });

  it('keeps every older refused sale under attention while searching', async () => {
    const red = sale('Red hat', 'rejected');
    const blue = sale('Blue shirt', 'rejected');
    vi.mocked(useOutstandingSales).mockReturnValue([red, blue]);
    await mount();
    expect(screen.getByTestId(`orders-attention-row-${red.id}`)).toBeTruthy();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'blue' } });
    expect(screen.getByTestId(`orders-attention-row-${blue.id}`)).toBeTruthy();
    expect(screen.getByTestId(`orders-attention-row-${red.id}`)).toBeTruthy();
    expect(screen.queryByTestId('orders-empty')).toBeNull();
  });

  it('two presses of Retry before React re-renders requeue the sale once', async () => {
    const refused = sale('Red hat', 'rejected', { error: { code: 'platform_error', message: 'Refused' } });
    withSales(refused);
    let resolve: (count: number) => void = () => {};
    const requeue = vi.fn(() => new Promise<number>((done) => { resolve = done; }));
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), requeue });
    await mount();
    const retry = screen.getByRole('button', { name: 'Retry' });
    // One act: the button is not yet disabled for the second press, so only the ref stops it.
    await act(async () => { fireEvent.click(retry); fireEvent.click(retry); });
    expect(requeue).toHaveBeenCalledExactlyOnceWith([refused.id]);
    await act(async () => { resolve(1); });
  });

  it.each([
    ['resolves 0', () => Promise.resolve(0)],
    ['rejects', () => Promise.reject(new Error('offline'))],
  ])('a Retry whose requeue %s leaves Retry enabled, and a second press requeues again', async (_, outcome) => {
    const refused = sale('Red hat', 'rejected', { error: { code: 'platform_error', message: 'Refused' } });
    withSales(refused);
    const requeue = vi.fn(outcome);
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), requeue });
    await mount();
    const retry = screen.getByRole('button', { name: 'Retry' });
    await act(async () => { fireEvent.click(retry); });
    expect(screen.getByRole('button', { name: 'Retry' }).getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(requeue).toHaveBeenCalledTimes(2);
    expect(requeue).toHaveBeenNthCalledWith(2, [refused.id]);
  });

  it('a refused sale the outbox cannot requeue is under attention with its notice and no Retry', async () => {
    const refused = sale('Red hat', 'rejected', { error: { code: 'idempotency_mismatch', message: 'Refused' } });
    withSales(refused);
    await mount();
    const notices = within(within(screen.getByTestId('orders-attention')).getByTestId(`orders-attention-row-${refused.id}-notices`));
    expect(notices.getByText("The online store has a different sale under this sale's number. Don't send it again; ask the store owner to compare the two."))
      .toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('a pending sale the outbox reports stuck is under attention, with the notices row\'s stuck-since line', async () => {
    const stuck = sale('Green scarf', 'pending');
    const waiting = sale('Blue shirt', 'pending');
    const firstFailedAt = new Date('2026-11-22T09:05:00').getTime();
    const entry = { commandId: stuck.commandId, since: firstFailedAt, firstFailedAt, reason: 'platform_error' };
    vi.mocked(useOutboxContext).mockReturnValue({
      ...useOutboxContext(), recent: [stuck, waiting], stuckCommandIds: [stuck.commandId],
      state: { pending: 2, sending: false, stuck: { commandIds: [stuck.commandId], since: firstFailedAt, firstFailedAt,
        reason: 'platform_error', orders: [entry] } },
    });
    await mount();
    const attention = within(screen.getByTestId('orders-attention'));
    expect(attention.getByTestId(`orders-attention-row-${stuck.id}`)).toBeTruthy();
    expect(screen.queryByTestId(`orders-attention-row-${waiting.id}`)).toBeNull();
    const since = new Date(firstFailedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    expect(within(attention.getByTestId(`orders-attention-row-${stuck.id}-notices`))
      .getByText(`Hasn't reached the online store since ${since}.`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    // A pending sale is still the outbox's to settle; TallyUI refuses to stamp it, so it gets no Handled (AUDIT 18).
    expect(screen.queryByTestId(`orders-attention-row-${stuck.id}-handled`)).toBeNull();
  });

  describe('Handled (AUDIT 18)', () => {
    const collection = {} as NonNullable<ReturnType<typeof useOutboxContext>['orders']>;
    const refusedSale = (extra: Partial<PosOrder> = {}) =>
      sale('Red hat', 'rejected', { error: { code: 'platform_error', message: 'Refused' }, ...extra });
    const withOrders = (...recent: PosOrder[]) => {
      const markAttentionHandled = vi.fn<ReturnType<typeof useOutboxContext>['markAttentionHandled']>().mockResolvedValue(true);
      vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent, orders: collection, markAttentionHandled });
      return markAttentionHandled;
    };
    const handledId = (order: PosOrder) => `orders-attention-row-${order.id}-handled`;

    it('shows the newest three refused sales and expands to all five, keeping hidden sales out of the store-wide table', async () => {
      listOrders.mockResolvedValueOnce({ orders: [], hasMore: false });
      const refused = [5, 4, 3, 2, 1].map(day => refusedSale({ createdAt: `2026-11-0${day}T12:00:00Z` }));
      const waiting = sale('Blue shirt', 'pending');
      withOrders(...refused, waiting);
      await mount();
      const table = within(screen.getByTestId('orders-table'));
      expect(table.getByTestId(`orders-row-${waiting.id}`)).toBeTruthy();
      const attention = within(screen.getByTestId('orders-attention'));
      expect(attention.getAllByRole('button', { name: 'Handled' }).map(button => button.dataset.testid))
        .toEqual(refused.slice(0, 3).map(handledId));
      for (const order of refused.slice(3)) {
        expect(attention.queryByTestId(`orders-attention-row-${order.id}`)).toBeNull();
        expect(table.queryByTestId(`orders-row-${order.id}`)).toBeNull();
      }
      const more = screen.getByTestId('orders-attention-more');
      expect(more.textContent).toBe('and 2 more');
      fireEvent.click(more);
      expect(attention.getAllByRole('button', { name: 'Handled' }).map(button => button.dataset.testid))
        .toEqual(refused.map(handledId));
      expect(screen.queryByTestId('orders-attention-more')).toBeNull();
    });

    it('shows all three refused sales without a more button', async () => {
      withOrders(refusedSale(), refusedSale(), refusedSale());
      await mount();
      expect(screen.getAllByRole('button', { name: 'Handled' })).toHaveLength(3);
      expect(screen.queryByTestId('orders-attention-more')).toBeNull();
    });

    it('brings up the fourth sale when the outbox drops a visible one', async () => {
      const refused = [4, 3, 2, 1].map(day => refusedSale({ createdAt: `2026-11-0${day}T12:00:00Z` }));
      withOrders(...refused);
      const { rerender } = render(<SessionProvider><OrdersScreen /><PortalHost /></SessionProvider>);
      await act(async () => {});
      expect(screen.getByTestId(handledId(refused[0]))).toBeTruthy();
      expect(screen.queryByTestId(handledId(refused[3]))).toBeNull();
      expect(screen.getByTestId('orders-attention-more').textContent).toBe('and 1 more');
      withOrders(...refused.slice(1));
      rerender(<SessionProvider><OrdersScreen /><PortalHost /></SessionProvider>);
      await act(async () => {});
      expect(screen.getByTestId(handledId(refused[3]))).toBeTruthy();
      expect(screen.queryByTestId('orders-attention-more')).toBeNull();
    });

    it('also shows an older sale whose store order was left, outside the three', async () => {
      const left = refusedSale({ createdAt: '2026-11-01T12:00:00Z',
        error: { code: 'platform_error', message: 'Refused', data: { orderId: 'order_01' } } });
      const refused = [5, 4, 3, 2].map(day => refusedSale({ createdAt: `2026-11-0${day}T12:00:00Z` }));
      withOrders(...refused, left);
      await mount();
      expect(screen.getByTestId(`orders-attention-row-${left.id}`)).toBeTruthy();
      expect(screen.getAllByRole('button', { name: 'Handled' })).toHaveLength(3);
      expect(screen.getByTestId('orders-attention-more').textContent).toBe('and 1 more');
    });

    it('sits at the right of the notice on a refused sale and calls the outbox once on a double press', async () => {
      const refused = refusedSale();
      const markAttentionHandled = withOrders(refused);
      let resolve: (stamped: boolean) => void = () => {};
      markAttentionHandled.mockImplementation(() => new Promise<boolean>((done) => { resolve = done; }));
      await mount();
      const notices = within(screen.getByTestId(`orders-attention-row-${refused.id}-notices`));
      const handled = notices.getByTestId(handledId(refused));
      const band = notices.getByTestId(`orders-attention-row-${refused.id}-band`);
      const retry = notices.getByTestId(`orders-attention-row-${refused.id}-retry`);
      expect(handled.parentElement).toBe(band);
      expect(band.lastElementChild).toBe(handled);
      expect(retry.parentElement).not.toBe(band);
      expect(band.contains(retry)).toBe(true);
      // One act: the button is not yet disabled for the second press, so only the ref stops it.
      await act(async () => { fireEvent.click(handled); fireEvent.click(handled); });
      expect(markAttentionHandled).toHaveBeenCalledExactlyOnceWith(refused.id);
      await act(async () => { resolve(true); });
    });

    it('puts the notice column first and Handled last in the band', async () => {
      const refused = refusedSale({ error: { code: 'idempotency_mismatch', message: 'Refused' } });
      withOrders(refused);
      await mount();
      const band = screen.getByTestId(`orders-attention-row-${refused.id}-band`);
      const notice = within(band).getByText("The online store has a different sale under this sale's number. Don't send it again; ask the store owner to compare the two.");
      expect(band.firstElementChild?.contains(notice)).toBe(true);
      expect(band.children).toHaveLength(2);
      expect(band.lastElementChild).toBe(screen.getByTestId(handledId(refused)));
      expect(within(band).queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it.each([
      ['resolves false', () => Promise.resolve(false)],
      ['rejects', () => Promise.reject(new Error('gone'))],
    ])('a stamp that %s leaves Handled enabled, and a second press stamps again', async (_, outcome) => {
      const refused = refusedSale();
      const markAttentionHandled = withOrders(refused);
      markAttentionHandled.mockImplementation(outcome);
      await mount();
      await act(async () => { fireEvent.click(screen.getByTestId(handledId(refused))); });
      expect(screen.getByTestId(handledId(refused)).getAttribute('aria-disabled')).not.toBe('true');
      await act(async () => { fireEvent.click(screen.getByTestId(handledId(refused))); });
      expect(markAttentionHandled).toHaveBeenCalledTimes(2);
      expect(markAttentionHandled).toHaveBeenNthCalledWith(2, refused.id);
    });

    it('a refused sale whose store order was left stays under attention with no Handled', async () => {
      const left = refusedSale({ error: { code: 'platform_error', message: 'Refused', data: { orderId: 'order_01' } } });
      withOrders(left);
      await mount();
      expect(within(screen.getByTestId('orders-attention')).getByTestId(`orders-attention-row-${left.id}`)).toBeTruthy();
      expect(screen.getByTestId(`order-left-on-store-${left.id}`)).toBeTruthy();
      expect(screen.queryByTestId(handledId(left))).toBeNull();
    });

    it('an admin-rejected sale with a store order gets Handled in Needs attention', async () => {
      const sale = refusedSale({ error: { code: 'platform_error', message: 'Refused',
        data: { platformCode: 'TALLY_ADMIN_REJECTED', orderId: 'order_01' } } });
      const markAttentionHandled = withOrders(sale);
      await mount();
      const attention = within(screen.getByTestId('orders-attention'));
      expect(attention.getByTestId(`orders-attention-row-${sale.id}`)).toBeTruthy();
      expect(screen.queryByTestId(`order-left-on-store-${sale.id}`)).toBeNull();
      const handled = attention.getByTestId(handledId(sale));
      await act(async () => { fireEvent.click(handled); });
      expect(markAttentionHandled).toHaveBeenCalledExactlyOnceWith(sale.id);
    });

    it('a sale stamped for its commandId leaves Needs attention and stays in the orders table', async () => {
      const refused = refusedSale();
      withOrders(refused);
      const { rerender } = render(<SessionProvider><OrdersScreen /><PortalHost /></SessionProvider>);
      await act(async () => {});
      expect(screen.getByTestId(handledId(refused))).toBeTruthy();
      withOrders({ ...refused, attentionHandledFor: refused.commandId });
      rerender(<SessionProvider><OrdersScreen /><PortalHost /></SessionProvider>);
      await act(async () => {});
      expect(screen.queryByTestId('orders-attention-title')).toBeNull();
      expect(screen.queryByTestId(handledId(refused))).toBeNull();
      expect(within(screen.getByTestId('orders-table')).getByTestId(`orders-row-${refused.id}`)).toBeTruthy();
    });

    it('the orders table never shows Handled', async () => {
      const refused = refusedSale();
      withOrders(refused, sale('Blue shirt', 'applied'));
      await mount();
      expect(screen.getAllByRole('button', { name: 'Handled' })).toHaveLength(1);
      expect(screen.getByTestId('orders-table').querySelector('[data-testid$="-handled"]')).toBeNull();
    });
  });

  it('Needs attention puts a day header before each day\'s stuck sales, and each notice stays under its sale', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 10, 25, 15, 0));
      const error = { code: 'platform_error', message: 'Refused' };
      const today = sale('Red hat', 'rejected', { error, createdAt: new Date(2026, 10, 25, 10, 0).toISOString() });
      const older = sale('Green scarf', 'rejected', { error, createdAt: new Date(2026, 10, 20, 10, 0).toISOString() });
      withSales(older, today);
      await mount();
      expect(screen.getByTestId('orders-attention-title').textContent).toBe('2 sales need attention');
      const attention = screen.getByTestId('orders-attention');
      const keep = ['day-2026-11-25', today.id, `${today.id}-notices`, 'day-2026-11-20', older.id, `${older.id}-notices`];
      const layout = Array.from(attention.querySelectorAll('[data-testid^="orders-attention-row-"]'),
        (element) => element.getAttribute('data-testid')!.replace('orders-attention-row-', '')).filter((id) => keep.includes(id));
      expect(layout).toEqual(keep);
      const heading = (day: string) => within(screen.getByTestId(`orders-attention-row-day-${day}`)).getByRole('heading').textContent;
      expect(heading('2026-11-25')).toBe('Today');
      expect(heading('2026-11-20')).toBe(new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(2026, 10, 20, 10, 0)));
    } finally { vi.useRealTimers(); }
  });

  it('opening a stuck pending sale from the all-sales table shows its stuck-since notice in the sheet', async () => {
    const stuck = sale('Green scarf', 'pending');
    const waiting = sale('Blue shirt', 'pending');
    const firstFailedAt = new Date('2026-11-22T09:05:00').getTime();
    const entry = { commandId: stuck.commandId, since: firstFailedAt, firstFailedAt, reason: 'platform_error' };
    vi.mocked(useOutboxContext).mockReturnValue({
      ...useOutboxContext(), recent: [stuck, waiting], stuckCommandIds: [stuck.commandId],
      state: { pending: 2, sending: false, stuck: { commandIds: [stuck.commandId], since: firstFailedAt, firstFailedAt,
        reason: 'platform_error', orders: [entry] } },
    });
    await mount();
    fireEvent.click(openButton('orders', stuck));
    expect((await screen.findByTestId('order-detail-notices')).textContent).toContain("Hasn't reached the online store since");
  });

  it('shows the empty state only when the search filters every sale out', async () => {
    withSales(sold());
    await mount();
    expect(screen.queryByTestId('orders-empty')).toBeNull();
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'no such sale' } });
    expect(screen.getByTestId('orders-empty').textContent).toBe(ORDERS_NO_MATCH_TEXT);
    expect(screen.getByTestId('orders-table-card')).toBeTruthy();
    expect(within(screen.getByTestId('orders-table-empty')).getByTestId('orders-empty')).toBeTruthy();
    fireEvent.click(screen.getByTestId('orders-clear-filters'));
    expect((screen.getByTestId('orders-search') as HTMLInputElement).value).toBe('');
    expect(screen.queryByTestId('orders-empty')).toBeNull();
    expect(screen.getByTestId('orders-table')).toBeTruthy();
  });

  it('stretches the tablet card in the scroll area when a search filters every sale out', async () => {
    withSales(sold());
    await mount();
    expect(classes(screen.getByTestId('orders-table-card'))).not.toContain('flex-1');
    fireEvent.change(screen.getByTestId('orders-search'), { target: { value: 'no such sale' } });
    expect(classes(screen.getByTestId('orders-table-card'))).toContain('flex-1');
    expect(classes(screen.getByTestId('orders-scroll'), 'contentContainerClassName')).toContain('grow');
  });

  it('on a phone the no-match block shows bare with no table card', async () => {
    setWindowWidth(390, 844);
    withSales(sold());
    await mount();
    const search = screen.getByTestId('orders-search') as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'no such sale' } });
    expect(screen.getByTestId('orders-empty').textContent).toBe(ORDERS_NO_MATCH_TEXT);
    expect(screen.queryByTestId('orders-table-card')).toBeNull();
    fireEvent.click(screen.getByTestId('orders-clear-filters'));
    expect(search.value).toBe('');
  });

  it('Clear filters also puts the filter pills back', async () => {
    withSales(sold());
    await mount();
    fireEvent.click(screen.getByTestId('order-filter-status'));
    fireEvent.click(screen.getByTestId('order-filter-status-pending'));
    expect((await screen.findByTestId('orders-empty')).textContent).toBe(ORDERS_NO_MATCH_TEXT);
    fireEvent.click(screen.getByTestId('orders-clear-filters'));
    expect(await screen.findByTestId('orders-table')).toBeTruthy();
  });
});

describe('orders on a phone (row 10.5)', () => {
  function sale(name: string, syncStatus: PosOrder['syncStatus'], extra: Partial<PosOrder> = {}): PosOrder {
    const builder = createOrderBuilder({ currency: 'EUR', taxContext: { pricesIncludeTax: false, getTaxRatePpm: () => 0 } });
    builder.addLine({ productId: name, variantId: name, name, unitPrice: { amount: 1200, currency: 'EUR' } });
    builder.addPayment({ method: 'cash', amountMinor: 1200 });
    return { ...finalizeOrder(builder.getSnapshot()), syncStatus, ...extra };
  }
  async function mount(...recent: PosOrder[]) {
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), recent });
    render(<SessionProvider><OrdersScreen /><PortalHost /></SessionProvider>);
    await act(async () => {});
  }
  const heads = ['Status', 'Order Number', 'Customer', 'Billing Address', 'Date Created', 'Cashier', 'Payment Method', 'Total'];

  it('on a phone shows number and customer, then status, short day and payment method, with the total at right', async () => {
    setWindowWidth(390, 844);
    const order = sale('Blue shirt', 'applied', { cashierRef: 'ann@store.test', customer: { id: 'c1', name: 'Ada Lovelace' } });
    await mount(order);
    const table = within(screen.getByTestId('orders-table'));
    const row = screen.getByTestId(`orders-row-${order.id}`);
    const cell = (name: string) => screen.getByTestId(`orders-row-${order.id}-${name}`).textContent;
    expect(cell('number')).toBe(orderReference(order));
    expect(cell('total')).toBe(formatMoney({ amount: order.totalMinor, currency: 'EUR' }));
    expect(cell('status')).toBe('Completed');
    expect(cell('customer')).toBe('\u00a0· Ada Lovelace');
    expect(cell('date')).toBe(formatShortDay(order.createdAt));
    expect(cell('payment')).toBe('\u00a0· Cash');
    for (const head of heads) expect(table.queryByText(head, { exact: true })).toBeNull();
    for (const name of ['billing', 'cashier', 'note-icon', 'refunded']) expect(screen.queryByTestId(`orders-row-${order.id}-${name}`)).toBeNull();
    expect(row.textContent).not.toContain('ann@store.test');
    expect(within(row).getByRole('button', { name: `Open order ${orderReference(order)}` })).toBeTruthy();

    act(() => { setWindowWidth(1024, 768); });
    const wide = within(screen.getByTestId('orders-table'));
    for (const head of heads) expect(wide.getByText(head, { exact: true })).toBeTruthy();
    expect(cell('cashier')).toBe('ann@store.test');
    expect(cell('payment')).toBe('Cash');
  });

  it('shows the refund under the original total on a phone', () => {
    setWindowWidth(390, 844);
    const order = sale('Blue shirt', 'applied');
    render(<OrdersTable testID="orders" rows={[
      { kind: 'local', key: order.id, order, storeId: 's1', refunds: [{ id: 'r1', amountMinor: 300 }] },
    ]} formatDate={formatOrderDate} onOpen={vi.fn()} />);
    const total = screen.getByTestId(`orders-row-${order.id}-total`);
    const refunded = screen.getByTestId(`orders-row-${order.id}-refunded`);
    expect(total.textContent).toBe(formatMoney({ amount: order.totalMinor, currency: 'EUR' }));
    expect(refunded.textContent).toBe(`−${formatMoney({ amount: 300, currency: 'EUR' })}`);
    expect(total.nextElementSibling).toBe(refunded);
  });

  it('groups the number with the customer and the status with the date on separate phone lines', async () => {
    setWindowWidth(390, 844);
    const order = sale('Blue shirt', 'applied');
    await mount(order);
    const cell = (name: string) => screen.getByTestId(`orders-row-${order.id}-${name}`);
    expect(cell('customer').parentElement!.contains(cell('number'))).toBe(true);
    expect(cell('status').parentElement!.contains(cell('customer'))).toBe(false);
    // A long customer name gives way; the number is never cut.
    expect(classes(cell('number'))).toContain('shrink-0');
    expect(cell('status').parentElement!.contains(cell('date'))).toBe(true);
  });

  it('shows a labelled note icon on a phone without showing the note text', async () => {
    setWindowWidth(390, 844);
    const order = sale('Blue shirt', 'applied', { note: 'Gift wrap' });
    await mount(order);
    const row = screen.getByTestId(`orders-row-${order.id}`);
    expect(within(row).getByTestId(`orders-row-${order.id}-note-icon`).getAttribute('aria-label')).toBe('Customer note');
    expect(row.textContent).not.toContain('Gift wrap');
  });

  it('omits the payment element on a phone when the sale has no payment method', async () => {
    setWindowWidth(390, 844);
    const order = sale('Blue shirt', 'applied', { payments: [] });
    await mount(order);
    const row = screen.getByTestId(`orders-row-${order.id}`);
    expect(within(row).queryByTestId(`orders-row-${order.id}-payment`)).toBeNull();
  });

  it('on a phone an attention row keeps its sync notice and Retry', async () => {
    setWindowWidth(390, 844);
    const refused = sale('Red hat', 'rejected', { error: { code: 'platform_error', message: 'Refused' } });
    let resolve: (count: number) => void = () => {};
    const requeue = vi.fn(() => new Promise<number>((done) => { resolve = done; }));
    vi.mocked(useOutboxContext).mockReturnValue({ ...useOutboxContext(), requeue });
    await mount(refused);
    const attention = within(screen.getByTestId('orders-attention'));
    expect(attention.queryByText('Billing Address', { exact: true })).toBeNull();
    const notices = within(attention.getByTestId(`orders-attention-row-${refused.id}-notices`));
    expect(notices.getByText("The online store refused this sale. Ask the store owner to look at the till's sync log.")).toBeTruthy();
    const retry = notices.getByRole('button', { name: 'Retry' });
    await act(async () => { fireEvent.click(retry); });
    await act(async () => { fireEvent.click(retry); });
    expect(requeue).toHaveBeenCalledExactlyOnceWith([refused.id]);
    expect(screen.queryByTestId('order-detail-sheet')).toBeNull();
    await act(async () => { resolve(1); });
  });

  it('on a phone the order detail shows the Billing Address and Cashier the row leaves out', async () => {
    setWindowWidth(390, 844);
    const order = sale('Blue shirt', 'applied', { cashierRef: 'ann@store.test',
      customer: { id: 'c1', name: 'Ada Lovelace', billing: { address1: 'Main St 5', city: 'Berlin', country: 'DE' } } });
    await mount(order);
    const row = screen.getByTestId(`orders-row-${order.id}`);
    expect(row.textContent).not.toContain('Main St 5');
    fireEvent.click(within(row).getByRole('button', { name: `Open order ${orderReference(order)}` }));
    const sheet = within(await screen.findByTestId('order-detail-sheet'));
    expect(sheet.getByTestId('order-detail-billing').textContent).toBe('Billing addressMain St 5\nBerlin\nDE');
    expect(sheet.getByTestId('order-detail-meta').textContent).toMatch(/ · ann@store\.test · $/);
  });
});
