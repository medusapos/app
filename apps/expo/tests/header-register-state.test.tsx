// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { awaitingStoreCount, HeaderRegisterState, wideRegisterState } from '../components/header-register-state';

afterEach(() => { cleanup(); });

describe('HeaderRegisterState', () => {
  it.each([
    ['Closed', 'Register: Closed'], ['Counting', 'Register: Counting'], ['Choose register', 'Choose register'],
    ['Offline', 'Register: Offline'],
    ['Offline · 1 sale to send', 'Register: Offline · 1 sale to send'],
    ['1 sale awaiting store', 'Register: 1 sale awaiting store'],
    ['3 sales awaiting store', 'Register: 3 sales awaiting store'],
  ] as const)('shows %s with the accessible name %s', (label, name) => {
    render(<HeaderRegisterState label={label} onPress={() => {}} />);
    const control = screen.getByTestId('header-register-state');
    expect(control.textContent).toBe(label);
    expect(screen.getByRole('button', { name })).toBe(control);
  });

  it('calls onPress when pressed', () => {
    const onPress = vi.fn();
    render(<HeaderRegisterState label="Closed" onPress={onPress} />);
    fireEvent.click(screen.getByTestId('header-register-state'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});

describe('awaitingStoreCount', () => {
  it.each([
    [true, { pending: 2 }, 0],
    [false, { pending: 2 }, 2],
    [true, { pending: 2, nextAttemptAt: 1 }, 2],
    [true, { pending: 2, lastRetryReason: 'error: x' }, 2],
    [true, { pending: 2, lastRetryReason: 'unauthorized' }, 2],
    [true, { pending: 2, lastRetryReason: 'downgraded' }, 0],
    [true, { pending: 0, nextAttemptAt: 1 }, 0],
  ] as const)('online=%s with %j returns %i', (online, state, expected) => {
    expect(awaitingStoreCount(online, state)).toBe(expected);
  });
});

describe('wideRegisterState', () => {
  type Register = Parameters<typeof wideRegisterState>[2];
  it.each([
    ['undefined binding', undefined, true, {}, 0, null],
    ['null binding', null, true, {}, 0, 'Choose register'],
    ['bound, sessions on, no session, online', 'register-1', true, { session: null, enabled: true }, 0, 'Closed'],
    ['session counting', 'register-1', true, { session: { status: 'counting' }, enabled: true }, 0, 'Counting'],
    ['session closed, not closing', 'register-1', true, { session: { status: 'closed' }, enabled: true, closing: false }, 0, 'Close not finished'],
    ['open session, offline', 'register-1', false, { session: { status: 'open' }, enabled: true }, 0, 'Offline'],
    ['open session, online, overdue', 'register-1', true, { session: { status: 'open' }, enabled: true, overdue: true }, 0, 'Overdue'],
    ['open session, online, not overdue', 'register-1', true, { session: { status: 'open' }, enabled: true, overdue: false }, 0, null],
    ['counting, approval required', 'register-1', true, { session: { status: 'counting', approval_required: true }, enabled: true }, 0, 'Approval needed'],
    ['open session, two awaiting', 'register-1', true, { session: { status: 'open' }, enabled: true }, 2, '2 sales awaiting store'],
    ['open session, one awaiting', 'register-1', true, { session: { status: 'open' }, enabled: true }, 1, '1 sale awaiting store'],
    ['offline, one awaiting', 'register-1', false, { session: { status: 'open' }, enabled: true }, 1, 'Offline · 1 sale to send'],
    ['overdue, two awaiting', 'register-1', true, { session: { status: 'open' }, enabled: true, overdue: true }, 2, 'Overdue'],
    ['sessions on, no session, two awaiting', 'register-1', true, { session: null, enabled: true }, 2, 'Closed'],
  ] as const)('%s reads %j', (_case, bound, online, register, awaiting, expected) => {
    expect(wideRegisterState(bound, online, { session: null, overdue: false, enabled: false, closing: false, ...register } as unknown as Register, awaiting))
      .toBe(expected);
  });
});
