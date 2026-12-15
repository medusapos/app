// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react';
import type { Closure } from '@tallyui/pos';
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

function closure(tender = 'cash'): Closure {
  return {
    id: 'closure-7', session_id: 'session-7', register_id: 'register-1', number: 7,
    opened_at: '2026-09-11T08:00:00Z', closed_at: '2026-09-11T16:00:00Z',
    till_expected: { [tender]: 14000 }, expected: { [tender]: 14000 }, counted: { [tender]: 15000 }, variance: { [tender]: 1000 },
    period_sales_total_minor: 0, period_refunds_total_minor: 0, perpetual_sales_total_minor: 0, perpetual_refunds_total_minor: 0,
    unsynced_count: 0, unsynced_total_minor: 0, software_version: 'test', breakdowns: {},
    order_ids: [], movement_ids: [], print_count: 0,
  };
}

beforeEach(() => { sessionStorage.clear(); vi.stubGlobal('localStorage', sessionStorage); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function mount(rows: RefusedRegisterRow[], forbidden = false) {
  const fixture = openRegisterFixture();
  vi.mocked(useRegister).mockReturnValue({ ...fixture, boundRegisterId: scope.registerId, refusedUpdates: rows,
    register: { ...fixture.register, session: null, lastClosure: closure() },
    registerOutbox: { ...fixture.registerOutbox, state: { ...fixture.registerOutbox.state,
      refused: forbidden ? { status: 403, reason: 'forbidden' } : undefined } },
  });
  await act(async () => {
    render(<><RegisterPanelSheet currency="EUR" store={{ name: 'Shop' }} online open onOpenChange={vi.fn()} /><PortalHost /></>);
  });
  return within(screen.getByTestId('last-closure'));
}

it('the last closure sheet shows the refused updates notice above the closure (#1303)', async () => {
  const sheet = await mount([payIn]);
  const notice = sheet.getByTestId('register-refused-updates');
  const opened = sheet.getByTestId('last-closure-opened');
  expect(notice.compareDocumentPosition(opened) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
});

it('no notice on the last closure sheet once the refusal is set aside', async () => {
  setAside(scope, [payIn.commandId]);
  const sheet = await mount([{ ...payIn, requeueable: false }]);
  expect(sheet.queryByTestId('register-refused-updates')).toBeNull();
});

it('no notice on the last closure sheet when POS access was refused', async () => {
  const sheet = await mount([payIn], true);
  expect(sheet.queryByTestId('register-refused-updates')).toBeNull();
});
