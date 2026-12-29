// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { PortalHost } from '@tallyui/primitives';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RefusedRegisterChip } from '../components/refused-register-chip';
import { setAside } from '../lib/register-set-aside';
import type { RefusedRegisterRow } from '../lib/refused-register-updates';

const scope = { baseUrl: 'https://store.test', registerId: 'reg' };
const payIn = { commandId: 'pay', label: { text: 'Pay in' }, requeueable: true };
const final = { commandId: 'final', label: { text: 'Register close' }, requeueable: false };
const register = vi.fn();
vi.mock('../lib/register-context', () => ({ useRegister: () => register() }));
vi.mock('../lib/session-context', () => ({ useSession: () => ({ session: { baseUrl: scope.baseUrl } }) }));

function renderChip(rows: RefusedRegisterRow[], { closed = false, forbidden = false } = {}) {
  register.mockReturnValue({ refusedUpdates: rows, boundRegisterId: scope.registerId, register: { session: closed ? null : { status: 'open' } },
    registerOutbox: { state: { refused: forbidden ? { status: 403, reason: 'forbidden' } : undefined }, requeue: vi.fn() } });
  return render(<><RefusedRegisterChip currency="EUR" /><PortalHost /></>);
}

beforeEach(() => { sessionStorage.clear(); vi.stubGlobal('localStorage', sessionStorage); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('renders nothing without refused rows', () => {
  expect(renderChip([]).container.firstChild).toBeNull();
});

it('counts only refusals not set aside', () => {
  setAside(scope, [final.commandId]);
  renderChip([payIn, final]);
  expect(screen.getByRole('button', { name: '1 refused register update' }).textContent).toBe('1 refused');
});

it('counts a requeueable row even when its id was set aside', () => {
  setAside(scope, [payIn.commandId]);
  renderChip([payIn, final]);
  expect(screen.getByRole('button', { name: '2 refused register updates' }).textContent).toBe('2 refused');
});

it('shows a refusal when the register is closed', () => {
  renderChip([payIn], { closed: true });
  expect(screen.getByTestId('header-refused-updates').textContent).toBe('1 refused');
});

it('renders nothing when POS access was refused', () => {
  expect(renderChip([payIn], { forbidden: true }).container.firstChild).toBeNull();
});

it('opens the notice in a dialog and closes it when the last row is set aside', async () => {
  renderChip([final]);
  expect(screen.queryByTestId('register-refused-updates')).toBeNull();
  fireEvent.click(screen.getByTestId('header-refused-updates'));
  const dialog = within(await screen.findByTestId('refused-updates-dialog'));
  expect(dialog.getByText('Refused register updates')).toBeTruthy();
  expect(dialog.getByTestId('register-refused-final').textContent).toBe('Register close');
  // The notice scrolls; the title and the close button stay outside it.
  const body = within(dialog.getByTestId('refused-updates-body'));
  expect(body.getByTestId('register-refused-updates')).toBeTruthy();
  expect(body.getByTestId('register-refused-set-aside')).toBeTruthy();
  expect(body.queryByText('Refused register updates')).toBeNull();
  expect(dialog.getByTestId('refused-updates-dialog-close')).toBeTruthy();
  expect(body.queryByTestId('refused-updates-dialog-close')).toBeNull();
  fireEvent.click(dialog.getByTestId('register-refused-set-aside'));
  expect(screen.queryByTestId('refused-updates-dialog')).toBeNull();
  expect(screen.queryByTestId('header-refused-updates')).toBeNull();
});
