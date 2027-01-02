import { expect, it, vi } from 'vitest';
import { toStoreClosure } from './closure-reads';
import { ClosureHistoryError, dayBefore, fetchClosureHistory } from './closure-history';
import { authHeaders } from './pos-connector';
import { NO_POS_ACCESS_MESSAGE } from './session';

const session = { baseUrl: 'https://shop.test', email: 'a@b.c', token: 't0k' };
const entry = { closureId: 'c3', number: 3, businessDay: '2026-11-09',
  openedAt: '2026-11-09T09:00:00Z', closedAt: '2026-11-09T18:00:00Z', periodSalesTotalMinor: 4500 };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

it('requests the bound register before a day, with the session token', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => response({ closures: [], more: false }));
  await fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, fetchImpl);
  expect(fetchImpl).toHaveBeenLastCalledWith(
    'https://shop.test/tally/v1/registers/reg%2F1/closures?limit=20&to=2026-11-09', { headers: authHeaders('t0k') });
  await fetchClosureHistory(session, 'reg/1', { to: '2026-11-09', before: 7 }, fetchImpl);
  expect(fetchImpl).toHaveBeenLastCalledWith(
    'https://shop.test/tally/v1/registers/reg%2F1/closures?limit=20&to=2026-11-09&before=7', { headers: authHeaders('t0k') });
});

it('sends cashier when given and leaves it out when not', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => response({ closures: [], more: false }));
  await fetchClosureHistory(session, 'reg/1', { to: '2026-11-09', before: 7, cashier: 'user 1' }, fetchImpl);
  expect(fetchImpl).toHaveBeenLastCalledWith(
    'https://shop.test/tally/v1/registers/reg%2F1/closures?limit=20&to=2026-11-09&before=7&cashier=user+1',
    { headers: authHeaders('t0k') });
  await fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, fetchImpl);
  expect(fetchImpl.mock.lastCall?.[0]).not.toContain('cashier');
});

it('returns the entries and more', async () => {
  const second = { closureId: 'c2', number: 2, openedAt: '2026-11-08T09:00:00Z',
    closedAt: '2026-11-08T18:00:00Z', periodSalesTotalMinor: 2000 };
  const fetchImpl = vi.fn<typeof fetch>(async () => response({
    closures: [entry, second].map((row) => ({ ...row, orderIds: ['o1'], counted: { cash: 4500 } })), more: true,
  }));
  const result = await fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, fetchImpl);
  expect(result).toEqual({ closures: [entry, second].map((row) => ({ ...row, counted: { cash: 4500 } })), more: true });
  expect(result.closures[1]).not.toHaveProperty('businessDay');
});

it('keeps well-formed optional fields and omits malformed ones without throwing', async () => {
  const fields = { registerId: 'register-1', closedBy: 'user-1', counted: { cash: 4400 }, tillExpected: { cash: 4500 }, openingFloatMinor: 1000,
    expected: { cash: 4400 }, variance: { cash: 0 } };
  const fetchImpl = vi.fn<typeof fetch>(async () => response({ closures: [
    { ...entry, ...fields }, { ...entry, registerId: 1, closedBy: null, counted: 'x', tillExpected: [1], openingFloatMinor: '1000',
      expected: [1], variance: { cash: 'x' } },
    { ...entry, openingFloatMinor: null },
  ], more: false }));
  await expect(fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, fetchImpl))
    .resolves.toEqual({ closures: [{ ...entry, ...fields }, entry, entry], more: false });
});

it('keeps only non-negative safe integer corrections counts', async () => {
  const rows = [0, 2, undefined, -1, 0.5, '2', Number.MAX_SAFE_INTEGER + 1].map((correctionsCount) => ({ ...entry, correctionsCount }));
  const page = await fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, async () => response({ closures: rows, more: false }));
  expect(page.closures).toStrictEqual([{ ...entry, correctionsCount: 0 }, { ...entry, correctionsCount: 2 }, entry, entry, entry, entry, entry]);
});

const correction = { id: 1, correctionId: 'k1', type: 'recount', createdAt: '2026-11-09T19:00:00.000Z', actor: { id: 'u1', name: 'Ana' },
  approver: null, reason: 'Again', figures: { counted: { cash: 4500 }, variance: { cash: 0 } } };

it("reads a row's corrections as the closure's own answer does", async () => {
  const corrections = [correction, { ...correction, id: 2, approver: { id: 'u2', name: 'Ben' }, type: 'late_refund', figures: { expected_delta: { card: 100 } } }];
  const page = await fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, async () => response({ closures: [{ ...entry, corrections }], more: false }));
  const base = { created_at: '2026-11-09T19:00:00.000Z', actor: { id: 'u1', name: 'Ana' }, reason: 'Again' };
  expect(page.closures[0].corrections).toStrictEqual([
    { ...base, id: 1, type: 'recount', approver: null, figures: { counted: { cash: 4500 }, variance: { cash: 0 } } },
    { ...base, id: 2, type: 'late_refund', approver: { id: 'u2', name: 'Ben' }, figures: { expected_delta: { card: 100 } } },
  ]);
  expect(page.closures[0].corrections).toStrictEqual(toStoreClosure({ ...entry, registerId: 'reg/1', sessionId: 's1', corrections }).corrections);
});

it('keeps a row whose corrections it cannot read as if none were sent, and the page with it', async () => {
  const unreadable = [null, 'x', {}, [null], [{ ...correction, type: 'late_tip' }], [correction, { ...correction, figures: null }], [{ ...correction, actor: 'Ana' }]];
  const rows = [...unreadable.map((corrections) => ({ ...entry, correctionsCount: 1, corrections })), entry];
  const page = await fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, async () => response({ closures: rows, more: false }));
  expect(page.closures).toStrictEqual([...unreadable.map(() => ({ ...entry, correctionsCount: 1 })), entry]);
});

it('maps 401, 403, other statuses, a network error and a bad body to its errors', async () => {
  const cases = [
    { status: 401, body: {}, code: 'unauthorized', message: 'Please sign in again.' },
    { status: 403, body: {}, code: 'forbidden', message: NO_POS_ACCESS_MESSAGE },
    { status: 500, body: {}, code: 'failed', message: 'Could not load closures' },
    { status: 500, body: { message: 'Unknown register' }, code: 'failed', message: 'Could not load closures' },
    { status: 404, body: { message: 'Not found' }, code: 'failed', message: 'Could not load closures' },
    { status: 404, body: {}, code: 'failed', message: 'Could not load closures' },
    { status: 200, body: { closures: 'x', more: false }, code: 'failed', message: 'Could not load closures' },
    { status: 200, body: { closures: [{ ...entry, number: '3' }], more: false },
      code: 'failed', message: 'Could not load closures' },
  ];
  for (const { status, body, code, message } of cases) {
    const fetchImpl = vi.fn<typeof fetch>(async () => response(body, status));
    const request = fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, fetchImpl);
    await expect(request).rejects.toBeInstanceOf(ClosureHistoryError);
    await expect(request).rejects.toMatchObject({ code, message });
  }
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('offline'));
  await expect(fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, fetchImpl))
    .rejects.toMatchObject({ code: 'failed', message: 'Could not load closures' });
});

it('reads a register the store has never seen as one without closures', async () => {
  await expect(fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, async () => response({ message: 'Unknown register' }, 404)))
    .resolves.toStrictEqual({ closures: [], more: false });
});

it('still fails on a 404 whose body is not JSON', async () => {
  const request = fetchClosureHistory(session, 'reg/1', { to: '2026-11-09' }, async () => new Response('<h1>Not Found</h1>', { status: 404 }));
  await expect(request).rejects.toBeInstanceOf(ClosureHistoryError);
  await expect(request).rejects.toMatchObject({ code: 'failed', message: 'Could not load closures' });
});

it('dayBefore steps back one calendar day', () => {
  expect(dayBefore('2026-11-10')).toBe('2026-11-09');
  expect(dayBefore('2026-03-01')).toBe('2026-02-28');
  expect(dayBefore('2024-03-01')).toBe('2024-02-29');
  expect(dayBefore('2026-01-01')).toBe('2025-12-31');
});
