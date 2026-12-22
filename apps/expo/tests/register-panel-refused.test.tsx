// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RegisterPanelSheet } from '../components/register';
import type { RefusedRegisterRow } from '../lib/refused-register-updates';
import { useRegister } from '../lib/register-context';
import { setAside } from '../lib/register-set-aside';
import { OPEN_SESSION, openRegisterFixture } from './register-fixture';

vi.mock('expo-localization', () => ({ getLocales: () => [{ languageTag: 'en-GB' }] }));
vi.mock('../lib/register-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/register-context')>(), useRegister: vi.fn(),
}));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: { baseUrl: scope.baseUrl, email: 'admin@store.test' } }) }));
vi.mock('../lib/outbox-context', () => ({ useOutboxContext: () => ({ orders: null }) }));
vi.mock('../lib/thermal-printing', () => ({ openCashDrawer: vi.fn() }));

const scope = { baseUrl: 'https://store.test', registerId: OPEN_SESSION.register_id };
const payIn = { commandId: 'cmd-pay', movementId: 'm1', label: { text: 'Pay in', amountMinor: 500 }, requeueable: true };

beforeEach(() => { sessionStorage.clear(); vi.stubGlobal('localStorage', sessionStorage); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const none = { amountMinor: 0, count: 0 };

async function mount(rows: RefusedRegisterRow[], forbidden = false, overrides: Partial<ReturnType<typeof useRegister>['register']> = {}) {
  const fixture = openRegisterFixture();
  const movement = { session_id: OPEN_SESSION.id, created_at_gmt: OPEN_SESSION.opened_at_gmt };
  const requeue = vi.fn(async () => 1);
  const onOpenChange = vi.fn();
  vi.mocked(useRegister).mockReturnValue({ ...fixture, boundRegisterId: scope.registerId, refusedUpdates: rows,
    register: { ...fixture.register, movements: [
      { ...movement, id: 'm1', type: 'paid_in', amountMinor: 500, reason: 'Change' },
      { ...movement, id: 'm2', type: 'paid_out', amountMinor: 200, reason: 'Supplies' },
    ],
    // The side panel lists movements under the expected cash, from these terms (TallyUI 6.51.0).
    terms: { floatMinor: 10000, cashSales: none, cashRefunds: none, lateCashRefunds: none, paidIn: { amountMinor: 500, count: 1 },
      paidOut: { amountMinor: 200, count: 1 }, noSales: 0, otherTenders: {}, sessionSalesMinor: 0, expected: { cash: 10300 } },
    ...overrides },
    registerOutbox: { ...fixture.registerOutbox, requeue, state: { ...fixture.registerOutbox.state,
      refused: forbidden ? { status: 403, reason: 'forbidden' } : undefined } },
  });
  await act(async () => {
    render(<><RegisterPanelSheet currency="EUR" store={{ name: 'Shop' }} online open onOpenChange={onOpenChange} /><PortalHost /></>);
  });
  return Object.assign(requeue, { onOpenChange });
}

function expandMovements() {
  fireEvent.click(screen.getByTestId('register-panel-expected'));
  expect(screen.getByTestId('movement-row-m1')).toBeTruthy();
  expect(screen.getByTestId('movement-row-m2')).toBeTruthy();
}

it('the register panel shows the refused updates notice and marks the refused pay in (AD1)', async () => {
  const requeue = await mount([payIn]);
  const notices = within(screen.getByTestId('register-panel-notices'));
  expect(notices.getByTestId('register-refused-updates')).toBeTruthy();
  const retry = notices.getByTestId('register-refused-retry');
  expandMovements();
  expect(screen.getByTestId('movement-refused-m1').textContent).toBe('Refused');
  expect(screen.queryByTestId('movement-refused-m2')).toBeNull();
  await act(async () => { fireEvent.click(retry); });
  expect(requeue).toHaveBeenCalledExactlyOnceWith([payIn.commandId]);
});

it('a refusal that is not a movement shows the notice but marks no row', async () => {
  await mount([{ commandId: 'cmd-close', label: { text: 'Register close' }, requeueable: false }]);
  expect(within(screen.getByTestId('register-panel-notices')).getByTestId('register-refused-updates')).toBeTruthy();
  expandMovements();
  expect(screen.queryAllByTestId(/^movement-refused-/)).toHaveLength(0);
});

it('a set-aside refusal leaves no notice and no mark', async () => {
  setAside(scope, [payIn.commandId]);
  await mount([{ ...payIn, requeueable: false }]);
  expect(screen.queryByTestId('register-panel-notices')).toBeNull();
  expandMovements();
  expect(screen.queryAllByTestId(/^movement-refused-/)).toHaveLength(0);
});

it('no notice or mark when POS access was refused', async () => {
  await mount([payIn], true);
  expect(screen.queryByTestId('register-panel-notices')).toBeNull();
  expandMovements();
  expect(screen.queryAllByTestId(/^movement-refused-/)).toHaveLength(0);
});

it('with no session, a set-aside of the last refused update closes the panel (#1302)', async () => {
  const { onOpenChange } = await mount([{ ...payIn, requeueable: false }], false, { session: null });
  const button = screen.getByTestId('register-refused-set-aside');
  expect(screen.getByRole('button', { name: 'Set aside on this device' })).toBe(button);
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
  await act(async () => { fireEvent.click(button); });
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

it('stays open while it still shows the session (#1302)', async () => {
  const { onOpenChange } = await mount([payIn]);
  expect(onOpenChange).not.toHaveBeenCalledWith(false);
});
