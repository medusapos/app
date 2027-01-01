import { expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError } from '@tallyui/core';
import { createClosureReads, toStoreClosure, withClosureReads } from './closure-reads';
import { READ_LIMIT_MS } from './limited-fetch';
import { createPosConnector } from './pos-connector';

const context = { baseUrl: 'https://store.test', connectorId: 'medusa', headers: { Authorization: 'Bearer token' },
  signal: new AbortController().signal };
const detail = { closureId: 'z/1', number: 2, registerId: 'register', sessionId: 'session', openedAt: '2026-12-01T10:00:00Z',
  closedAt: '2026-12-01T16:00:00Z', tillExpected: { cash: 1100 }, closedBy: 'cashier', unsyncedCount: 0 };
const input = { correctionId: 'correction-1', counted: { cash: 2000 }, reason: 'Second count' };
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

it('R1: get uses the judged expected figures, or the till figures when absent', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ closure: { ...detail, expected: { cash: 2100 } } }))
    .mockResolvedValueOnce(response({ closure: detail }));
  const reads = createClosureReads(fetchImpl);
  expect(await reads.get(context, detail.closureId)).toMatchObject({ id: detail.closureId, expected: { cash: 2100 },
    tillExpected: { cash: 1100 }, closedBy: { id: 'cashier' }, reason: '', printCount: 0 });
  expect(fetchImpl).toHaveBeenCalledWith(`${context.baseUrl}/tally/v1/closures/z%2F1`, { headers: context.headers, signal: expect.any(AbortSignal) });
  expect((await reads.get(context, detail.closureId))?.expected).toEqual(detail.tillExpected);
});

it('R2: maps each correction and the store count', () => {
  const actor = { id: 'cashier', name: 'Cashier' }, approver = { id: 'manager', name: 'Manager' };
  const correction = { type: 'recount', actor, reason: input.reason, figures: { counted: input.counted, variance: { cash: -100 } } };
  const corrections = [null, approver].map((approver, index) => ({ ...correction, id: index + 1, approver,
    createdAt: detail.closedAt, correctionId: `r${index}` }));
  const mapped = toStoreClosure({ ...detail, corrections, correctionsCount: 2 });
  expect(mapped.correctionsCount).toBe(2);
  expect(mapped.corrections).toEqual([null, approver].map((approver, index) => ({ ...correction, id: index + 1,
    created_at: detail.closedAt, approver })));
});

it('R3: distinguishes missing, unauthorized and failed reads', async () => {
  const reads = createClosureReads(vi.fn<typeof fetch>().mockResolvedValueOnce(response({}, 404))
    .mockResolvedValueOnce(response({}, 401)).mockResolvedValueOnce(response({}, 500))
    .mockResolvedValueOnce(response({ closure: { ...detail, corrections: [{ type: 'unknown' }] } })));
  expect(await reads.get(context, 'z')).toBeNull();
  await expect(reads.get(context, 'z')).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
  await expect(reads.get(context, 'z')).rejects.toThrow("Couldn't load this closure.");
  await expect(reads.get(context, 'z')).rejects.toThrow("Couldn't load this closure.");
});

it('R4: sends the recount and only the supplied approval to the closure URL', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => response({ closure: detail }));
  const reads = createClosureReads(fetchImpl);
  for (const body of [input, { ...input, approval: { username: 'manager', password: 'test' } }]) {
    expect(await reads.recount(context, detail.closureId, body)).toEqual({ closure: toStoreClosure(detail) });
    expect(fetchImpl).toHaveBeenLastCalledWith(`${context.baseUrl}/tally/v1/closures/z%2F1/recount`, {
      method: 'POST', headers: { ...context.headers, 'content-type': 'application/json' }, signal: expect.any(AbortSignal), body: JSON.stringify(body),
    });
  }
});

it.each([undefined, 0, 3])('sends afterRecount only when supplied (%s)', async (afterRecount) => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response({ closure: detail }));
  const body = afterRecount === undefined ? input : { ...input, afterRecount };
  await createClosureReads(fetchImpl).recount(context, detail.closureId, body);
  expect(JSON.parse(String(fetchImpl.mock.calls[0][1]?.body))).toStrictEqual(body);
});

it('treats newer_recount as a refusal only with HTTP 409', async () => {
  const error = { code: 'newer_recount' };
  const reads = createClosureReads(vi.fn<typeof fetch>().mockResolvedValueOnce(response(error, 409))
    .mockResolvedValueOnce(response(error, 400)));
  await expect(reads.recount(context, 'z', input)).resolves.toEqual({ refused: 'newer_recount' });
  await expect(reads.recount(context, 'z', input)).rejects.toThrow("Couldn't record the recount.");
});

it.each([[404, 'not_found'], [400, 'invalid'], [409, 'invalid'], [409, 'approval_required'], [429, 'approval_locked'],
  [403, 'approval_forbidden'], [401, 'approval_invalid']] as const)('R5: %i %s is a recount refusal', async (status, code) => {
  const reads = createClosureReads(vi.fn<typeof fetch>().mockResolvedValue(response({ code }, status)));
  expect(await reads.recount(context, 'z', input)).toEqual({ refused: code });
});

it('R5: an unpaired code is not an approval refusal', async () => {
  const reads = createClosureReads(vi.fn<typeof fetch>().mockResolvedValueOnce(response({}, 401))
    .mockResolvedValueOnce(response({ code: 'approval_required' }, 400)));
  await expect(reads.recount(context, 'z', input)).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
  await expect(reads.recount(context, 'z', input)).rejects.toThrow("Couldn't record the recount.");
});

it('R6: exposes closures starting at contract 16', () => {
  const connector = createPosConnector();
  expect(withClosureReads(connector, 16).closures).toBeDefined();
  for (const contract of [15, undefined]) {
    const result = withClosureReads(connector, contract);
    expect(result).toBe(connector);
    expect('closures' in result).toBe(false);
  }
});

it('R7: rejects incomplete corrections and maps an absent approver to null', () => {
  const incomplete = { id: 1, type: 'recount' };
  const withoutReason = { ...incomplete, createdAt: detail.closedAt, actor: { id: 'u', name: 'Cashier' }, figures: {} };
  const withoutApprover = { ...withoutReason, reason: input.reason };
  const correction = { ...withoutApprover, approver: null };
  expect(toStoreClosure({ ...detail, corrections: [correction] }).corrections?.[0].approver).toBeNull();
  for (const entry of [incomplete, { ...correction, id: '1' }, { ...correction, createdAt: 1 },
    { ...correction, actor: 'Ann' }, { ...correction, actor: null }, { ...correction, actor: { name: 'Cashier' } },
    { ...correction, actor: { id: 'u' } }, { ...correction, approver: 'Ben' }, { ...correction, approver: { id: 'u2' } },
    { ...correction, approver: { name: 'Ben' } },
    { ...withoutReason, approver: null }, { ...correction, figures: null }]) {
    expect(() => toStoreClosure({ ...detail, corrections: [entry] })).toThrow("Couldn't load this closure.");
  }
  expect(toStoreClosure({ ...detail, corrections: [withoutApprover] }).corrections?.[0].approver).toBeNull();
  const approver = { id: 'u2', name: 'Ben' };
  expect(toStoreClosure({ ...detail, corrections: [{ ...correction, approver }] }).corrections?.[0].approver).toEqual(approver);
});

it('R8: requires a string closureId', () => {
  const { closureId, ...withoutId } = detail;
  for (const invalid of [withoutId, { ...withoutId, closureId: 1 }]) {
    expect(() => toStoreClosure(invalid)).toThrow("Couldn't load this closure.");
  }
});

it('R9: a successful recount with a malformed closure resolves without a closure', async () => {
  const reads = createClosureReads(vi.fn<typeof fetch>().mockResolvedValue(response({ closure: { nope: true } })));
  await expect(reads.recount(context, detail.closureId, input)).resolves.toStrictEqual({});
});

it('R10: a 200 recount with invalid JSON or a null body rejects', async () => {
  for (const result of [new Response('<html></html>'), response(null)]) {
    const reads = createClosureReads(vi.fn<typeof fetch>().mockResolvedValue(result));
    await expect(reads.recount(context, detail.closureId, input)).rejects.toThrow("Couldn't record the recount.");
  }
});

it('R11: maps the count note, cleaned, and leaves it out when blank', () => {
  expect(toStoreClosure({ ...detail, countNote: '  Short by 2.00, drawer jammed \u0007 ' }).countNote).toBe('Short by 2.00, drawer jammed');
  expect(toStoreClosure({ ...detail, countNote: 'a'.repeat(1200) }).countNote).toBe('a'.repeat(1000));
  for (const inputDetail of [{ ...detail, countNote: '   ' }, { ...detail, countNote: 42 }, detail]) {
    const mapped = toStoreClosure(inputDetail);
    expect('countNote' in mapped).toBe(false);
  }
});

it("R12: a closure with the store's list of what it left out reads and recounts as one without (contract 40)", async () => {
  const totals = { more: true, count: 1000, byMethod: { cash: 1000 } }, at = detail.closedAt;
  const unlisted = {
    sales: { ...totals, rows: [{ orderId: 'order', clientOrderId: 'sale', displayId: '7', createdAt: at, state: 'counted_elsewhere', closureNumber: 1, byMethod: { cash: 1000 } }] },
    refunds: { ...totals, rows: [{ clientRefundId: 'refund', orderId: 'order', createdAt: at, state: 'unfinished', byMethod: { cash: 1000 } }] },
    movements: { count: 1, rows: [{ id: 'movement', type: 'paid_in', amountMinor: 300 }] },
  };
  const results = await Promise.all([detail, { ...detail, unlisted }].map(async closure => {
    const reads = createClosureReads(vi.fn<typeof fetch>().mockImplementation(async () => response({ closure })));
    return [toStoreClosure(closure), await reads.get(context, detail.closureId), await reads.recount(context, detail.closureId, input)];
  }));
  expect(results[1]).toStrictEqual(results[0]);
  expect(results[0][2]).toEqual({ closure: toStoreClosure(detail) });
});

it('R13: a closure read and a recount the store never answers both end after 30 seconds', async () => {
  vi.useFakeTimers();
  try {
    const reads = createClosureReads(vi.fn<typeof fetch>(() => new Promise<Response>(() => {})));
    const read = vi.fn(), recount = vi.fn();
    void reads.get(context, 'z').catch(read);
    void reads.recount(context, 'z', input).catch(recount);
    await vi.advanceTimersByTimeAsync(READ_LIMIT_MS - 1);
    expect(read).not.toHaveBeenCalled();
    expect(recount).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledOnce();
    expect(recount.mock.calls).toEqual([[new Error("Couldn't record the recount.")]]);
  } finally {
    vi.useRealTimers();
  }
});

it("R15: a recount the caller breaks off ends its request at once", async () => {
  const caller = new AbortController();
  const fetchImpl = vi.fn<typeof fetch>((_url, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  }));
  const saving = createClosureReads(fetchImpl).recount({ ...context, signal: caller.signal }, 'z', input);
  expect(fetchImpl.mock.calls[0]![1]!.signal!.aborted).toBe(false);
  caller.abort();
  expect(fetchImpl.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  await expect(saving).rejects.toThrow("Couldn't record the recount.");
});

it('R14: a recount whose answer starts with status 200 and never ends rejects after 30 seconds', async () => {
  vi.useFakeTimers();
  try {
    // As in a browser: the body breaks off when the request's signal aborts.
    const reads = createClosureReads(vi.fn<typeof fetch>(async (_url, init) => new Response(new ReadableStream({
      start: (body) => init!.signal!.addEventListener('abort', () => body.error(init!.signal!.reason)),
    }))));
    const saved = vi.fn(), failed = vi.fn();
    void reads.recount(context, 'z', input).then(saved, failed);
    await vi.advanceTimersByTimeAsync(READ_LIMIT_MS - 1);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failed.mock.calls).toEqual([[new Error("Couldn't record the recount.")]]);
    expect(saved).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});
