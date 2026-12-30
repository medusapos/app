// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RegisterSessionClosedError, RegisterSessionRequiredError, type CashMovement } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MOVEMENT_TOAST_MS } from '../components/movement-toast';
import { RegisterPanelSheet } from '../components/register';
import { DEFAULT_CART_SETTINGS, saveCartSettings } from '../lib/cart-settings';
import { heldSettings } from '../lib/held-settings';
import { useRegister } from '../lib/register-context';
import type { Session } from '../lib/session';
import { useSession } from '../lib/session-context';
import { openCashDrawerOrThrow } from '../lib/thermal-printing';
import { openRegisterFixture } from './register-fixture';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ orders: null }) }));
vi.mock('../lib/thermal-printing', () => ({ openCashDrawer: vi.fn(), openCashDrawerOrThrow: vi.fn() }));

const recordMovement = vi.fn();
const voidMovement = vi.fn();
const toast = () => screen.getByTestId('movement-toast');
const pressUndo = () => fireEvent.click(screen.getByTestId('movement-toast-undo'));

beforeEach(() => {
  recordMovement.mockReset().mockResolvedValue({ id: 'movement-1' });
  voidMovement.mockReset().mockResolvedValue(undefined);
  vi.mocked(useSession).mockReturnValue({ session: { baseUrl: 'https://store-toast.test', email: 'admin@store.test', token: 't',
    capabilities: { register: 3 } as Session['capabilities'] } } as ReturnType<typeof useSession>);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

async function mount(blind = false) {
  const fixture = openRegisterFixture();
  vi.mocked(useRegister).mockReturnValue({ ...fixture, register: { ...fixture.register, blind,
    movements: [{ id: 'movement-1', session_id: 'session-1', type: 'paid_in', amountMinor: 500, reason: 'Change' } as CashMovement],
    actions: { ...fixture.register.actions, recordMovement, voidMovement } } });
  await act(async () => {
    render(<><RegisterPanelSheet currency="EUR" store={{ name: 'Shop' }} online open onOpenChange={vi.fn()} /><PortalHost /></>);
  });
}

async function record(type = 'paid-in', amount = '5.00') {
  fireEvent.click(screen.getByTestId(`register-panel-${type}`));
  const sheet = within(screen.getByTestId('movement-sheet'));
  if (type === 'no-sale') fireEvent.click(sheet.getByTestId('movement-reason-drawer-check'));
  else {
    fireEvent.change(sheet.getByTestId('movement-amount'), { target: { value: amount } });
    fireEvent.change(sheet.getByTestId('movement-reason'), { target: { value: 'Change' } });
  }
  await act(async () => { fireEvent.click(sheet.getByTestId('movement-confirm')); });
}

it('shows the paid in amount and undoes the recorded movement', async () => {
  await mount();
  await record();
  expect(within(toast()).getByText(/^Paid in €?\s?5[.,]00\s?€?$/)).toBeTruthy();
  await act(async () => { pressUndo(); });
  expect(voidMovement).toHaveBeenCalledExactlyOnceWith('movement-1');
  expect(screen.queryByTestId('movement-toast')).toBeNull();
});

it('replaces a paid in with the paid out amount and its own Undo', async () => {
  await mount();
  await record();
  recordMovement.mockResolvedValueOnce({ id: 'movement-2' });
  await record('paid-out', '2.00');
  expect(within(toast()).getByText(/^Paid out €?\s?2[.,]00\s?€?$/)).toBeTruthy();
  await act(async () => { pressUndo(); });
  expect(voidMovement).toHaveBeenCalledExactlyOnceWith('movement-2');
});

it.each([['no-sale', false, 'No sale'], ['paid-in', true, 'Paid in']] as const)(
  '%s omits the amount (blind: %s)', async (type, blind, text) => {
    await mount(blind);
    await record(type);
    expect(within(toast()).getByText(text, { exact: true })).toBeTruthy();
  });

it('leaves a refused record error in the sheet without a toast', async () => {
  recordMovement.mockRejectedValueOnce(new Error('The register is closed.'));
  await mount();
  await record();
  expect(within(screen.getByTestId('movement-sheet')).getByText('The register is closed.')).toBeTruthy();
  expect(screen.queryByTestId('movement-toast')).toBeNull();
});

it('announces a refused Undo without offering Undo again', async () => {
  const error = new Error('The register is closed.');
  const warn = vi.spyOn(console, 'warn');
  voidMovement.mockRejectedValueOnce(error);
  await mount();
  await record();
  await act(async () => { pressUndo(); });
  expect(toast().getAttribute('role')).toBe('alert');
  expect(within(toast()).getByText('The movement could not be undone: The register is closed.')).toBeTruthy();
  expect(screen.queryByTestId('movement-toast-undo')).toBeNull();
  expect(voidMovement).toHaveBeenCalledExactlyOnceWith('movement-1');
  expect(warn).toHaveBeenCalledWith(error);
  fireEvent.click(screen.getByTestId('movement-toast-close'));
  expect(screen.queryByTestId('movement-toast')).toBeNull();
});

it.each([
  ['no session open for sales', new RegisterSessionRequiredError(), "The movement could not be undone: the register isn't open for sales now."],
  ['a closed session', new RegisterSessionClosedError(), 'The movement could not be undone: its register session is closed.'],
  ['any other code', new Error('invalid_void_target'), 'The movement could not be undone.'],
  ['a sentence', new Error('Storage is full'), 'The movement could not be undone: Storage is full'],
])('says in plain words why Undo failed: %s', async (_name, error, text) => {
  const warn = vi.spyOn(console, 'warn');
  voidMovement.mockRejectedValueOnce(error);
  await mount();
  await record();
  await act(async () => { pressUndo(); });
  expect(within(toast()).getByText(text, { exact: true })).toBeTruthy();
  expect(warn).toHaveBeenCalledWith(error);
});

it('gives each new toast the full four seconds', async () => {
  await mount();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  expect(MOVEMENT_TOAST_MS).toBe(4_000);
  await record();
  act(() => { vi.advanceTimersByTime(2_000); });
  await record('no-sale');
  act(() => { vi.advanceTimersByTime(MOVEMENT_TOAST_MS - 1); });
  expect(within(toast()).getByText('No sale')).toBeTruthy();
  act(() => { vi.advanceTimersByTime(1); });
  expect(screen.queryByTestId('movement-toast')).toBeNull();
});

it('does not void twice while the first Undo is pending', async () => {
  let finish!: () => void;
  voidMovement.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  await mount();
  await record();
  act(() => { pressUndo(); pressUndo(); });
  expect(voidMovement).toHaveBeenCalledExactlyOnceWith('movement-1');
  await act(async () => { finish(); });
  expect(screen.queryByTestId('movement-toast')).toBeNull();
});

it('shows a late refusal for four seconds even after the recorded toast expired', async () => {
  let refuse!: (error: Error) => void;
  voidMovement.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
  await mount();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await record();
  pressUndo();
  act(() => { vi.advanceTimersByTime(MOVEMENT_TOAST_MS); });
  expect(screen.queryByTestId('movement-toast')).toBeNull();
  await act(async () => { refuse(new Error('The register is closed.')); });
  act(() => { vi.advanceTimersByTime(MOVEMENT_TOAST_MS - 1); });
  expect(toast().getAttribute('role')).toBe('alert');
  act(() => { vi.advanceTimersByTime(1); });
  expect(screen.queryByTestId('movement-toast')).toBeNull();
});

describe('the drawer for paid in and paid out', () => {
  const kick = vi.mocked(openCashDrawerOrThrow);
  const OPENED = /^Paid in €?\s?5[.,]00\s?€? · drawer opened$/;
  const FAILED = /^Paid in €?\s?5[.,]00\s?€? · the drawer did not open$/;
  const setting = (on: boolean, email = 'admin@store.test') =>
    saveCartSettings(heldSettings, 'https://store-toast.test', { ...DEFAULT_CART_SETTINGS, openDrawerOnMovement: on }, email);
  let kicks: { opens: () => void; fails: (error: Error) => void }[];
  const opens = (n = 0) => act(async () => { kicks[n]!.opens(); });
  const fails = (n = 0) => act(async () => { kicks[n]!.fails(new Error('No answer')); });
  const retry = () => screen.queryByTestId('movement-toast-open-drawer');
  const gone = () => expect(screen.queryByTestId('movement-toast')).toBeNull();
  // react-native-web attaches its press handlers after the paint.
  const pressRetry = (count: number) => waitFor(() => { fireEvent.click(retry()!); expect(kick).toHaveBeenCalledTimes(count); });

  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } });
    kicks = [];
    kick.mockReset().mockImplementation((_orders, onStart) => new Promise<void>((resolve, reject) => {
      onStart?.(); kicks.push({ opens: resolve, fails: reject });
    }));
    setting(true);
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each(['paid-in', 'paid-out'])('%s asks for the drawer once, after the record, without waiting for it', async (type) => {
    let recorded!: (row: { id: string }) => void;
    recordMovement.mockReturnValueOnce(new Promise((resolve) => { recorded = resolve; }));
    await mount();
    await record(type);
    expect(kick).not.toHaveBeenCalled();
    await act(async () => { recorded({ id: 'movement-1' }); });
    expect(kick).toHaveBeenCalledExactlyOnceWith(null, expect.any(Function));
    expect(screen.queryByTestId('movement-sheet')).toBeNull();
  });

  it('asks for nothing on a No sale or a refused movement', async () => {
    await mount();
    await record('no-sale');
    // The No sale sheet's own kick passes no onStart.
    expect(kick.mock.calls.filter(([, onStart]) => onStart)).toEqual([]);
    kick.mockClear();
    recordMovement.mockRejectedValueOnce(new Error('The register is closed.'));
    cleanup();
    await mount();
    await record();
    expect(kick).not.toHaveBeenCalled();
  });

  it("reads the signed-in cashier's setting at each movement", async () => {
    setting(false);
    setting(true, 'ben@store.test');
    await mount();
    await record();
    expect(kick).not.toHaveBeenCalled();
    setting(true);
    await record();
    expect(kick).toHaveBeenCalledOnce();
  });

  it("keeps today's toast when no printer opens the drawer", async () => {
    kick.mockReset().mockResolvedValue(undefined);
    await mount();
    await record();
    expect(kick).toHaveBeenCalledOnce();
    expect(within(toast()).getByText(/^Paid in €?\s?5[.,]00\s?€?$/)).toBeTruthy();
  });

  it('says the drawer opened, for four more seconds, with Undo', async () => {
    await mount();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await record();
    act(() => { vi.advanceTimersByTime(3_000); });
    await opens();
    act(() => { vi.advanceTimersByTime(MOVEMENT_TOAST_MS - 1); });
    expect(within(toast()).getByText(OPENED)).toBeTruthy();
    expect(screen.getByTestId('movement-toast-undo')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1); });
    gone();
  });

  it.each(['opens', 'fails'] as const)('after the first toast timed out, a drawer that %s', async (result) => {
    await mount();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await record();
    act(() => { vi.advanceTimersByTime(MOVEMENT_TOAST_MS); });
    gone();
    if (result === 'opens') { await opens(); gone(); return; }
    await fails();
    act(() => { vi.advanceTimersByTime(MOVEMENT_TOAST_MS * 10); });
    expect(within(toast()).getByText(FAILED)).toBeTruthy();
    expect(toast().getAttribute('role')).toBe('alert');
    fireEvent.click(screen.getByTestId('movement-toast-close'));
    gone();
  });

  it.each([['opens', 'toast'], ['fails', 'toast'], ['fails', 'pending'], ['fails', 'panel']] as const)(
    'a drawer that %s after an undo says nothing (%s)', async (result, how) => {
      let finish = () => {};
      if (how === 'pending') voidMovement.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
      // A blind panel lists the movements without the drawer's terms; its own Undo goes through the same action.
      await mount(how === 'panel');
      await record();
      if (how === 'panel') fireEvent.click(screen.getByTestId('register-panel-movements'));
      await act(async () => { fireEvent.click(screen.getByTestId(how === 'panel' ? 'movement-void-movement-1' : 'movement-toast-undo')); });
      expect(voidMovement).toHaveBeenCalledExactlyOnceWith('movement-1');
      await (result === 'opens' ? opens() : fails());
      expect(retry()).toBeNull();
      await act(async () => { finish(); });
      gone();
    });

  it.each(['opens', 'fails'] as const)('drops a drawer that %s once a newer movement is recorded', async (result) => {
    await mount();
    await record();
    recordMovement.mockResolvedValueOnce({ id: 'movement-2' });
    await record('no-sale');
    await (result === 'opens' ? opens() : fails());
    expect(within(toast()).getByText('No sale', { exact: true })).toBeTruthy();
  });

  it('Open drawer tries once at a time, keeps the warning on a failure and says when it opened', async () => {
    await mount();
    await record();
    await fails();
    await pressRetry(2);
    fireEvent.click(retry()!);
    expect(kick).toHaveBeenCalledTimes(2);
    await fails(1);
    expect(within(toast()).getByText(FAILED)).toBeTruthy();
    await pressRetry(3);
    await opens(2);
    expect(within(toast()).getByText(OPENED)).toBeTruthy();
    expect(retry()).toBeNull();
    expect(recordMovement).toHaveBeenCalledOnce();
  });

  it.each([[undefined, null], [new Error('Storage is full'), 'The movement could not be undone: Storage is full']])(
    'Undo from the warning voids the movement (refused: %s)', async (error, text) => {
      if (error) voidMovement.mockRejectedValueOnce(error);
      await mount();
      await record();
      await fails();
      await waitFor(() => { pressUndo(); expect(voidMovement).toHaveBeenCalledExactlyOnceWith('movement-1'); });
      if (text) expect(await within(toast()).findByText(text)).toBeTruthy();
      else await waitFor(gone);
    });

  it('keeps the amount off both texts on a blind register', async () => {
    await mount(true);
    await record();
    await fails();
    expect(within(toast()).getByText('Paid in · the drawer did not open', { exact: true })).toBeTruthy();
    await pressRetry(2);
    await opens(1);
    expect(within(toast()).getByText('Paid in · drawer opened', { exact: true })).toBeTruthy();
  });
});
