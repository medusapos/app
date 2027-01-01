// @vitest-environment jsdom
// Opening a register compares this device's clock with the store's: a real RegisterProvider over a real order store
// (memory storage), with only the connector's storeClock faked.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindRegister, RegisterClockQuestionError, useRegisterSession, type Closure } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { RegisterClosedSheet, RegisterGate } from '../components/register';
import { openOrderStore, registerCollections } from '../lib/order-store';
import { DEFAULT_REGISTERS, RegisterProvider, useRegister, type RegisterContextValue } from '../lib/register-context';
import { useSession } from '../lib/session-context';
import { storeClock } from './pos-connector-mock';
import { openRegisterFixture } from './register-fixture';

vi.mock('../lib/pos-connector', async (importOriginal) => (await import('./pos-connector-mock')).mockPosConnector(importOriginal));
vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ orders: null, stuckCommandIds: [] }), useOutboxOrders: () => null }));
vi.mock('../lib/register-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/register-context')>();
  return { ...actual, useRegister: vi.fn(actual.useRegister) };
});
vi.mock('@tallyui/pos', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tallyui/pos')>();
  return { ...actual, useRegisterSession: vi.fn(actual.useRegisterSession) };
});

const HOUR = 60 * 60 * 1000;
const fromNow = (ms: number) => ({ at: new Date(Date.now() + ms).toISOString(), refusesAhead: true as const });
const realUseRegister = vi.mocked(useRegister).getMockImplementation()!;
let sequence = 0;
let baseUrl: string;
let store: Awaited<ReturnType<typeof openOrderStore>>;

function signedIn(token: string | null) {
  vi.mocked(useSession).mockReturnValue({ session: token === null ? null : { baseUrl, email: 'admin@store.test', token },
    reportNoPosAccess: vi.fn() } as unknown as ReturnType<typeof useSession>);
}
beforeEach(async () => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
  baseUrl = `https://register-clock-${++sequence}.test`;
  signedIn('token-1');
  storeClock.mockResolvedValue(undefined);
  store = await openOrderStore(baseUrl);
  await bindRegister(registerCollections(store.orders).sessions, baseUrl, DEFAULT_REGISTERS[0]);
});
afterEach(async () => {
  cleanup();
  await store.close();
  vi.mocked(useRegister).mockImplementation(realUseRegister);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const gate = () => <RegisterGate currency="EUR" online refused={null} cartEmpty openSaleCount={0}
  focus={{ key: 0, handled: { current: 0 } }}>{null}</RegisterGate>;
const till = () => <RegisterProvider orders={store.orders} deviceId="test-device">{gate()}</RegisterProvider>;
const stored = () => registerCollections(store.orders).sessions.find().exec();
const amount = () => screen.getByTestId<HTMLInputElement>('open-register-amount');
const card = () => screen.getByTestId('open-register-card').textContent;
const press = () => act(async () => { fireEvent.click(screen.getByTestId('open-register-button')); });
async function enterAndOpen() {
  fireEvent.change(await screen.findByTestId('open-register-amount'), { target: { value: '100.00' } });
  await press();
}
const opened = () => waitFor(() => expect(screen.queryByTestId('open-register-card')).toBeNull());

describe('the clock check when a register is opened', () => {
  it("opens at once when the store's time is this device's, asked at the store's address with the token", async () => {
    storeClock.mockImplementation(async () => fromNow(0));
    render(till());
    await enterAndOpen();
    await opened();
    expect(await stored()).toHaveLength(1);
    expect(storeClock).toHaveBeenCalledOnce();
    expect(storeClock.mock.calls[0][0]).toMatchObject({ baseUrl, headers: { Authorization: 'Bearer token-1' } });
  });

  it('sends the token as it is at the press, not at the render that made the reader', async () => {
    const view = render(till());
    await screen.findByTestId('open-register-card');
    const { readStoreClock } = vi.mocked(useRegisterSession).mock.lastCall![0];
    signedIn('token-2');
    view.rerender(till());
    await readStoreClock!();
    expect(storeClock.mock.lastCall![0].headers).toMatchObject({ Authorization: 'Bearer token-2' });
    await enterAndOpen();
    await opened();
    expect(storeClock.mock.lastCall![0].headers).toMatchObject({ Authorization: 'Bearer token-2' });
  });

  it('asks nothing without a store address', async () => {
    signedIn(null);
    render(till());
    expect(await vi.mocked(useRegisterSession).mock.lastCall![0].readStoreClock!()).toBeUndefined();
    expect(storeClock).not.toHaveBeenCalled();
  });

  it("asks when the store's clock is an hour ahead, reads it again and opens once with Open anyway", async () => {
    storeClock.mockImplementation(async () => fromNow(HOUR));
    render(till());
    await enterAndOpen();
    expect(card()).toContain("but the online store's shows");
    expect(await stored()).toHaveLength(0);
    // TallyUI ignores a second press within half a second.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(screen.getByTestId('open-register-button').textContent).toBe('Open anyway');
    await press();
    await opened();
    expect(await stored()).toHaveLength(1);
    expect(storeClock).toHaveBeenCalledTimes(2);
  });

  it("refuses when this device is two days ahead of the store", async () => {
    storeClock.mockImplementation(async () => fromNow(-48 * HOUR));
    render(till());
    await enterAndOpen();
    expect(card()).toContain("which can't be right");
    expect(screen.getByTestId('open-register-button').textContent).toBe('Open register');
    expect(await stored()).toHaveLength(0);
  });

  it("opens when the store's time can't be read", async () => {
    render(till());
    await enterAndOpen();
    await opened();
    expect(storeClock).toHaveBeenCalledOnce();
    expect(await stored()).toHaveLength(1);
  });

  it('another register starts with no question and an empty amount', async () => {
    const at = new Date().toISOString();
    const bound = (id: string) => {
      const fixture = openRegisterFixture();
      vi.mocked(useRegister).mockReturnValue({ ...fixture, boundRegisterId: id, register: { ...fixture.register, session: null,
        actions: { ...fixture.register.actions, openSession: vi.fn().mockRejectedValue(new RegisterClockQuestionError(at, at, 'store')) },
      } } as unknown as RegisterContextValue);
    };
    bound('register-a');
    const view = render(gate());
    await enterAndOpen();
    expect(card()).toContain('Open anyway');
    bound('register-b');
    view.rerender(gate());
    expect(card()).not.toContain('Open anyway');
    expect(card()).not.toContain("the online store's shows");
    expect(amount().value).toBe('');
  });
});

it('the closing report after a close names the changed payment methods', async () => {
  const fixture = openRegisterFixture();
  const at = new Date().toISOString();
  const lastClosure = { id: 'c1', session_id: 'session-1', register_id: 'register-1', store_key: baseUrl, business_day: '2026-09-28', number: 3,
    opened_at: at, closed_at: at, till_expected: { cash: 1000 }, expected: { cash: 1000 }, counted: { cash: 1000 }, variance: { cash: 0 },
    period_sales_total_minor: 1000, period_refunds_total_minor: 0, perpetual_sales_total_minor: 1000, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', order_ids: [], movement_ids: [], print_count: 0,
    breakdowns: { tender_corrections: [{ order_id: 'o1', sale: 'A-1', payment_id: 'p1', amount_minor: 1000, from_method: 'cash',
      to_method: 'external', by: 'admin@store.test', at }] } } as unknown as Closure;
  vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register, session: null, lastClosure },
    close: { ...fixture.close, shown: 'c1' } } as unknown as RegisterContextValue);
  render(<><RegisterClosedSheet currency="EUR" store={{ name: 'Test shop' }} /><PortalHost /></>);
  expect(within(await screen.findByTestId('closure-sheet')).getByTestId('closure-tender-changes').textContent).toContain('Cash to Card terminal');
});
