// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { RegisterSessionClosedError, RegisterSessionRequiredError } from '@tallyui/pos';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MOVEMENT_TOAST_MS } from '../components/movement-toast';
import { RegisterPanelSheet } from '../components/register';
import { useRegister } from '../lib/register-context';
import type { Session } from '../lib/session';
import { useSession } from '../lib/session-context';
import { openRegisterFixture } from './register-fixture';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/session-context', () => ({ useSession: vi.fn() }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ orders: null }) }));
vi.mock('../lib/thermal-printing', () => ({ openCashDrawer: vi.fn() }));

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
