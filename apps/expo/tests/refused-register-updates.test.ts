import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { RegisterCommand } from '@tallyui/pos';
import { expect, it } from 'vitest';
import { isTimeRefusal, refusedRegisterUpdates } from '../lib/refused-register-updates';

const rejected: RegisterCommand = {
  key: 'movement:1', registerId: 'reg', seq: 1, commandId: 'cmd', type: 'register.movement.record', version: 1,
  payload: {}, syncStatus: 'rejected', createdAt: '', updatedAt: '', error: { code: 'internal_error', message: 'raw store error' },
};

it.each<[string, RegisterCommand['payload'], string, number?]>([
  ['register.movement.record', { type: 'paid_in', amountMinor: 123 }, 'Pay in', 123],
  ['register.movement.record', { type: 'paid_out', amountMinor: 456 }, 'Pay out', 456],
  ['register.movement.record', { type: 'no_sale', amountMinor: 0 }, 'No sale'],
  ['register.movement.void', {}, 'Void of a pay in/out'],
  ['register.session.open', { countedFloatMinor: 0 }, 'Register open', 0],
  ['register.session.transition', {}, 'Register close'],
  ['register.closure.submit', { number: 7, counted: { cash: 834 } }, 'Closure #7', 834],
  ['register.closure.submit', { number: 8, counted: {} }, 'Closure #8'],
  ['register.future', {}, 'Register update'],
])('labels %s %j', (type, payload, text, amountMinor) => {
  const command = { ...rejected, type: type as RegisterCommand['type'], payload };
  expect(refusedRegisterUpdates([command], 'reg')).toEqual([{ commandId: 'cmd', label: { text, amountMinor }, requeueable: true }]);
});

it.each(['register_session_already_open', 'register_approval_required', 'register_approval_invalid'])(
  'leaves %s to its own card', (code) => {
    expect(refusedRegisterUpdates([{ ...rejected, error: { code, message: 'raw' } }], 'reg')).toEqual([]);
  });

it.each(['register_session_superseded', 'register_session_abandoned', 'register_session_closed', 'idempotency_mismatch'])(
  'lists %s without retry', (code) => {
    expect(refusedRegisterUpdates([{ ...rejected, error: { code, message: 'raw' } }], 'reg')).toMatchObject([{ requeueable: false }]);
  });

it('omits other registers and commands that are not rejected', () => {
  expect(refusedRegisterUpdates([{ ...rejected, registerId: 'other' }, { ...rejected, syncStatus: 'pending' },
    { ...rejected, syncStatus: 'applied' }], 'reg')).toEqual([]);
});

it('keeps a string movement id only for recorded movements', () => {
  const command = { ...rejected, payload: { type: 'paid_in', amountMinor: 123, movementId: 'm1' } };
  const [movement, transition, invalid] = refusedRegisterUpdates([command,
    { ...command, type: 'register.session.transition' }, { ...command, payload: { movementId: 1 } }], 'reg');
  expect(movement.movementId).toBe('m1');
  expect(transition).not.toHaveProperty('movementId');
  expect(invalid).not.toHaveProperty('movementId');
});

const outside = 'must be a time from 2020-01-01T00:00:00Z to 2026-12-31T09:00:00Z';
it('marks only an update refused for its time, and keeps Retry for it', () => {
  const rows = [
    { code: 'invalid_payload', message: `createdAt ${outside}` },
    { code: 'invalid_payload', message: `createdAt must be an RFC 3339 time with Z or an offset; payload.openedAt ${outside}; payload.closedAt ${outside}` },
    { code: 'invalid_payload', message: 'payload.amountMinor: expected an integer' },
    { code: 'internal_error', message: `createdAt ${outside}` },
    { code: 'invalid_payload' } as RegisterCommand['error'], undefined,
  ].flatMap((error) => refusedRegisterUpdates([{ ...rejected, error }], 'reg'));
  expect(rows.map((row) => row.refusedForTime)).toEqual([true, true, undefined, undefined, undefined, undefined]);
  expect(rows.every((row) => row.requeueable)).toBe(true);
});

it("knows the plugin's own words for a time outside the range", () => {
  const source = readFileSync(path.resolve(__dirname, '../../../packages/medusa-plugin/src/workflows/client-time.ts'), 'utf8');
  const words = [...source.matchAll(/`\$\{path\} (must be a time [^`]*)`/g)].map((match) => match[1]);
  expect(words).toHaveLength(1);
  expect(isTimeRefusal({ code: 'invalid_payload', message: `createdAt ${words[0].replace('${bound}', '2026-12-31T09:00:00Z')}` })).toBe(true);
});
