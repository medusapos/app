import { afterEach, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError, CustomerServiceError } from '@tallyui/core';
import { emailReceipt, RECEIPT_EMAIL_FAILED } from './receipt-email';
import { drainReceiptEmailQueue, enqueueReceiptEmail, loadReceiptEmailQueue, paidEmailNotice, receiptEmailQueued, receiptEmailQueueKey,
  RECEIPT_EMAIL_QUEUE_LIMIT, removeQueuedReceiptEmail, retryQueuedReceiptEmail, retryableReceiptEmailError } from './receipt-email-queue';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const baseUrl = 'https://store.test';
const address = 'buyer@example.com';
const pending = { saleId: 'one', email: address, queuedAt: 1000, nextAttemptAt: 0, attempts: 0, status: 'pending' } as const;
const failed = { ...pending, status: 'failed', lastError: 'Invalid address' } as const;
const sent = { saleId: 'one', email: 'corrected@example.com', at: 2000 };

it('N1: ignores rows and sends without a matching sale', () => {
  expect(paidEmailNotice([failed], undefined, sent)).toBeUndefined();
  expect(paidEmailNotice([], 'one', null)).toBeUndefined();
  expect(paidEmailNotice([failed], 'two', sent)).toBeUndefined();
});

it('N2: shows the newest queued or failed row and supplies a missing failure reason', () => {
  const later = { ...pending, email: sent.email, queuedAt: 1500 };
  expect(paidEmailNotice([later, failed], 'one', null)).toEqual({ kind: 'queued', email: later.email });
  expect(paidEmailNotice([pending, { ...failed, queuedAt: 1500 }], 'one', null))
    .toEqual({ kind: 'failed', email: address, reason: failed.lastError });
  expect(paidEmailNotice([{ ...pending, status: 'failed' }], 'one', null))
    .toEqual({ kind: 'failed', email: address, reason: RECEIPT_EMAIL_FAILED });
});

it('N3: shows a successful send to the corrected address after a refusal', () => {
  expect(paidEmailNotice([failed], 'one', sent)).toEqual({ kind: 'sent', email: sent.email });
});

it('N4: shows a re-queue refusal after an earlier send', () => {
  expect(paidEmailNotice([{ ...failed, queuedAt: 3000 }], 'one', sent))
    .toEqual({ kind: 'failed', email: address, reason: failed.lastError });
});

it('N5: shows the drained send even though the older refusal remains queued', async () => {
  const { enqueue, load, now, drain, send, onSent } = fixture();
  enqueue();
  send.mockRejectedValueOnce(new CustomerServiceError('invalid', failed.lastError, { status: 400 }));
  await drain();
  now.mockReturnValue(1500);
  const [, newer] = enqueue('one', sent.email);
  now.mockReturnValue(2000);
  await drain();
  expect(load()).toMatchObject([{ email: address, status: 'failed' }]);
  expect(onSent).toHaveBeenCalledExactlyOnceWith(newer);
  expect(paidEmailNotice(load(), 'one', { saleId: newer.saleId, email: newer.email, at: now() }))
    .toEqual({ kind: 'sent', email: sent.email });
});

it('N6: prefers the send when timestamps tie', () => {
  expect(paidEmailNotice([failed], 'one', { ...sent, at: failed.queuedAt })).toEqual({ kind: 'sent', email: sent.email });
});

function fixture() {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const now = vi.fn(() => 1000);
  const send = vi.fn<(id: string, email: string, clientEmailId?: string) => Promise<void>>().mockResolvedValue(undefined);
  const resolveOrderId = vi.fn<(id: string) => Promise<string | undefined>>(async id => `store-${id}`);
  const onSent = vi.fn();
  const onUnauthorized = vi.fn();
  return { storage, now, send, resolveOrderId, onSent, onUnauthorized,
    enqueue: (id = 'one', email = address, attempted = false, orderId?: string, clientEmailId?: string) =>
      enqueueReceiptEmail(storage, baseUrl, id, email, now(), attempted, orderId, clientEmailId),
    load: () => loadReceiptEmailQueue(storage, baseUrl),
    drain: () => drainReceiptEmailQueue({ baseUrl, storage, now, send, resolveOrderId, onSent, onUnauthorized }) };
}

it('resets only a stored failed row for retry', () => {
  const { storage, load } = fixture();
  storage.setItem(receiptEmailQueueKey(baseUrl), JSON.stringify([{ ...failed, attempts: 4, nextAttemptAt: 3000 }]));
  expect(retryQueuedReceiptEmail(storage, baseUrl, pending)).toBe(true);
  expect(load()).toEqual([pending]);
  const write = vi.spyOn(storage, 'setItem');
  expect(retryQueuedReceiptEmail(storage, baseUrl, failed)).toBe(false);
  expect(retryQueuedReceiptEmail(storage, baseUrl, { ...failed, queuedAt: 0 })).toBe(false);
  expect(write).not.toHaveBeenCalled();
  expect(load()).toEqual([pending]);
});

it('removes only the matching sale, email and queue time', () => {
  const { storage, load } = fixture();
  const others = [{ ...pending, saleId: 'two' }, { ...pending, email: sent.email }, { ...pending, queuedAt: 5 }];
  storage.setItem(receiptEmailQueueKey(baseUrl), JSON.stringify([pending, ...others]));
  expect(removeQueuedReceiptEmail(storage, baseUrl, pending)).toBe('removed');
  expect(load()).toEqual(others);
  expect(removeQueuedReceiptEmail(storage, baseUrl, pending)).toBe('missing');
});

it('refuses removal during send and releases the failed row after rejection', async () => {
  const { enqueue, send, storage, load, drain } = fixture();
  const [row] = enqueue();
  let rejectSend!: (error: Error) => void;
  send.mockImplementationOnce(() => new Promise((_, reject) => { rejectSend = reject; }));
  const running = drain();
  await vi.waitFor(() => expect(send).toHaveBeenCalled());
  expect(removeQueuedReceiptEmail(storage, baseUrl, row)).toBe('in-flight');
  expect(load()).toEqual([row]);
  rejectSend(new Error('x'));
  await running;
  expect(load()[0].status).toBe('failed');
  expect(removeQueuedReceiptEmail(storage, baseUrl, row)).toBe('removed');
});

it('refuses removal during order lookup and releases the unresolved row', async () => {
  const { enqueue, resolveOrderId, storage, drain } = fixture();
  const [row] = enqueue();
  let finishLookup!: (id: undefined) => void;
  resolveOrderId.mockImplementationOnce(() => new Promise(resolve => { finishLookup = resolve; }));
  const running = drain();
  await vi.waitFor(() => expect(resolveOrderId).toHaveBeenCalled());
  expect(removeQueuedReceiptEmail(storage, baseUrl, row)).toBe('in-flight');
  finishLookup(undefined);
  await running;
  expect(removeQueuedReceiptEmail(storage, baseUrl, row)).toBe('removed');
});

it('Q1: writes a trimmed pending row under the store key and loads it after reload', () => {
  const { enqueue, storage } = fixture();
  const expected = [{ saleId: 'one', email: address, queuedAt: 1000, attempts: 0, nextAttemptAt: 0, status: 'pending' }];
  expect(enqueue('one', ` ${address} `)).toEqual(expected);
  expect(JSON.parse(storage.getItem(`medusapos.receipt-email-queue.${baseUrl}`)!)).toEqual(expected);
  expect(loadReceiptEmailQueue(storage, baseUrl)).toEqual(expected);
});

it('Q2: joins the same pending sale and address unchanged but appends a different address', () => {
  const { enqueue, now } = fixture();
  const original = enqueue();
  now.mockReturnValue(2000);
  expect(enqueue('one', address, true)).toEqual(original);
  expect(enqueue('one', 'other@example.com').map(row => row.email)).toEqual([address, 'other@example.com']);
});

it('Q3: a failed immediate send starts at one attempt with 30 seconds of backoff', () => {
  expect(fixture().enqueue('one', address, true)[0]).toMatchObject({ attempts: 1, nextAttemptAt: 31_000 });
});

it('Q4: keeps each store’s queue separate', () => {
  const { enqueue, storage } = fixture();
  enqueue();
  expect(loadReceiptEmailQueue(storage, 'https://another.store')).toEqual([]);
});

it('Q5: bad JSON, non-arrays and unavailable storage read as empty; malformed rows are dropped', () => {
  const { load, storage, enqueue } = fixture();
  const key = receiptEmailQueueKey(baseUrl);
  for (const raw of ['broken', '{}']) {
    storage.setItem(key, raw);
    expect(load()).toEqual([]);
  }
  const rows = enqueue();
  storage.setItem(key, JSON.stringify([null, ...rows, { ...rows[0], attempts: '0' }]));
  expect(load()).toEqual(rows);
  vi.spyOn(storage, 'getItem').mockImplementation(() => { throw new Error('Unavailable'); });
  vi.spyOn(storage, 'setItem').mockImplementation(() => { throw new Error('Unavailable'); });
  expect(load()).toEqual([]);
  expect(() => enqueue()).not.toThrow();
});

it('confirms only a stored pending row for the same sale and trimmed address', () => {
  const { storage, enqueue } = fixture();
  enqueue();
  expect(receiptEmailQueued(storage, baseUrl, 'one', address)).toBe(true);
  expect(receiptEmailQueued(storage, baseUrl, 'one', ` ${address} `)).toBe(true);
  expect(receiptEmailQueued(storage, baseUrl, 'two', address)).toBe(false);
  expect(receiptEmailQueued(storage, baseUrl, 'one', sent.email)).toBe(false);
  storage.setItem(receiptEmailQueueKey(baseUrl), JSON.stringify([failed]));
  expect(receiptEmailQueued(storage, baseUrl, 'one', address)).toBe(false);
});

it('confirms a failed write only when the email was already waiting', () => {
  const { storage, enqueue } = fixture();
  enqueue();
  vi.spyOn(storage, 'setItem').mockImplementation(() => { throw new Error('Unavailable'); });
  enqueue('two');
  expect(receiptEmailQueued(storage, baseUrl, 'two', address)).toBe(false);
  enqueue();
  expect(receiptEmailQueued(storage, baseUrl, 'one', address)).toBe(true);
  expect(receiptEmailQueued(null, baseUrl, 'one', address)).toBe(false);
});

it('Q6: evicts the oldest failed rows over the limit and never drops a pending row', () => {
  const { storage, enqueue } = fixture();
  const [pending] = enqueue();
  const rows = Array.from({ length: RECEIPT_EMAIL_QUEUE_LIMIT - 1 }, (_, index) => ({ ...pending, saleId: String(index) }));
  storage.setItem(receiptEmailQueueKey(baseUrl), JSON.stringify([...rows,
    { ...pending, status: 'failed', queuedAt: 4000 }, { ...pending, status: 'failed', queuedAt: 2000 }]));
  const first = enqueue('0');
  expect(first).toHaveLength(RECEIPT_EMAIL_QUEUE_LIMIT);
  expect(first.filter(row => row.status === 'failed').map(row => row.queuedAt)).toEqual([4000]);
  expect(enqueue('extra').filter(row => row.status === 'failed')).toEqual([]);
  expect(enqueue('another').map(row => row.saleId)).toEqual([...rows.map(row => row.saleId), 'extra', 'another']);
});

it('D1: sends resolved rows oldest first, removes them and reports each sent row', async () => {
  const { enqueue, load, now, drain, send, onSent } = fixture();
  const [later] = enqueue('later');
  now.mockReturnValue(500);
  const [, earlier] = enqueue('earlier');
  await drain();
  expect(send.mock.calls).toEqual([['store-earlier', address, undefined], ['store-later', address, undefined]]);
  expect(load()).toEqual([]);
  expect(onSent.mock.calls).toEqual([[earlier], [later]]);
});

it('O1: sends a row with a store order id to it without asking the outbox, and still asks for one without', async () => {
  const { enqueue, load, drain, send, resolveOrderId } = fixture();
  enqueue('elsewhere', address, false, 'order_9');
  enqueue('two');
  await drain();
  expect(send.mock.calls).toEqual([['order_9', address, undefined], ['store-two', address, undefined]]);
  expect(resolveOrderId.mock.calls).toEqual([['two']]);
  expect(load()).toEqual([]);
});

it('O2: drops a row whose store order id is malformed', () => {
  const { storage, load } = fixture();
  const kept = { ...pending, orderId: 'order_9' };
  storage.setItem(receiptEmailQueueKey(baseUrl), JSON.stringify([kept, ...['', 9, null].map(orderId => ({ ...pending, orderId }))]));
  expect(load()).toEqual([kept]);
});

it('O3: a refused row keeps its store order id through Send again', async () => {
  const { enqueue, storage, load, drain, send, resolveOrderId } = fixture();
  enqueue('elsewhere', address, false, 'order_9');
  send.mockRejectedValueOnce(new CustomerServiceError('invalid', failed.lastError, { status: 400 }));
  await drain();
  expect(retryQueuedReceiptEmail(storage, baseUrl, load()[0])).toBe(true);
  expect(load()).toMatchObject([{ status: 'pending', orderId: 'order_9' }]);
  await drain();
  expect(send).toHaveBeenLastCalledWith('order_9', address, undefined);
  expect(resolveOrderId).not.toHaveBeenCalled();
});

it('O4: an email already waiting without a store order id takes the one given later', () => {
  const { enqueue } = fixture();
  const [row] = enqueue();
  expect(enqueue('one', address, false, 'order_9')).toEqual([{ ...row, orderId: 'order_9' }]);
});

it('E1: every try of a row, Send again included, sends the id the row was stored with', async () => {
  const { enqueue, storage, load, now, drain, send } = fixture();
  enqueue('one', address, true, undefined, 'press-1');
  now.mockReturnValue(31_000);
  send.mockRejectedValueOnce(new CustomerServiceError('network', 'Offline'));
  await drain();
  now.mockReturnValue(load()[0].nextAttemptAt);
  send.mockRejectedValueOnce(new CustomerServiceError('invalid', failed.lastError, { status: 400 }));
  await drain();
  expect(retryQueuedReceiptEmail(storage, baseUrl, load()[0])).toBe(true);
  await drain();
  expect(send.mock.calls).toEqual(Array(3).fill(['store-one', address, 'press-1']));
  expect(load()).toEqual([]);
});

it.each([undefined, '', 'a'.repeat(65), 7, null])('E2: a stored row whose id is %j is sent without one', async (clientEmailId) => {
  const { storage, load, drain, send } = fixture();
  storage.setItem(receiptEmailQueueKey(baseUrl), JSON.stringify([{ ...pending, clientEmailId }]));
  expect(load()).toEqual([pending]);
  await drain();
  expect(send).toHaveBeenCalledExactlyOnceWith('store-one', address, undefined);
  expect(load()).toEqual([]);
});

it('E3: a second Send while a row waits leaves the row with its own id', () => {
  const { enqueue } = fixture();
  const original = enqueue('one', address, false, undefined, 'press-1');
  expect(original).toMatchObject([{ clientEmailId: 'press-1' }]);
  expect(enqueue('one', address, true, undefined, 'press-2')).toEqual(original);
});

it('D2: skips an unresolved sale without spending an attempt and sends the next one', async () => {
  const { enqueue, load, resolveOrderId, drain, send } = fixture();
  const unresolved = enqueue();
  enqueue('two');
  resolveOrderId.mockResolvedValueOnce(undefined);
  await drain();
  expect(send).toHaveBeenCalledExactlyOnceWith('store-two', address, undefined);
  expect(load()).toEqual(unresolved);
});

it('D3: a network failure spends one attempt, defers even a requested extra pass and waits for backoff', async () => {
  const { enqueue, load, now, drain, send } = fixture();
  enqueue();
  enqueue('two');
  send.mockRejectedValueOnce(new CustomerServiceError('network', 'Offline'));
  await Promise.all([drain(), drain()]);
  expect(send).toHaveBeenCalledExactlyOnceWith('store-one', address, undefined);
  expect(load()[0]).toMatchObject({ status: 'pending', attempts: 1, nextAttemptAt: 31_000 });
  now.mockReturnValue(30_999);
  await drain();
  expect(send.mock.calls).toEqual([['store-one', address, undefined], ['store-two', address, undefined]]);
  now.mockReturnValue(31_000);
  await drain();
  expect(send).toHaveBeenNthCalledWith(3, 'store-one', address, undefined);
  expect(load()).toEqual([]);
});

it('D4: doubles backoff and keeps the store reason when the sixth retry fails', async () => {
  const { enqueue, load, now, drain, send } = fixture();
  enqueue();
  send.mockRejectedValue(new CustomerServiceError('server', 'Mail unavailable', { status: 503 }));
  for (const delay of [30_000, 60_000, 120_000, 240_000, 480_000]) {
    await drain();
    expect(load()[0].nextAttemptAt).toBe(now() + delay);
    now.mockReturnValue(now() + delay);
  }
  await drain();
  expect(load()[0]).toMatchObject({ status: 'failed', attempts: 6, lastError: 'Mail unavailable (gave up after 6 tries)' });
  await drain();
  expect(send).toHaveBeenCalledTimes(6);
});

it('D5: keeps a refused row with the store message and continues to the next sale', async () => {
  const { enqueue, load, drain, send } = fixture();
  enqueue();
  enqueue('two');
  send.mockRejectedValueOnce(new CustomerServiceError('invalid', 'Invalid email address.', { status: 400 }));
  await drain();
  expect(load()).toMatchObject([{ saleId: 'one', status: 'failed', lastError: 'Invalid email address.' }]);
  expect(send).toHaveBeenNthCalledWith(2, 'store-two', address, undefined);
});

it('D6: a 401 signals unauthorized and ends the pass without changing the queue', async () => {
  const { enqueue, load, drain, send, onUnauthorized } = fixture();
  enqueue();
  const original = enqueue('two');
  send.mockRejectedValueOnce(new ConnectorUnauthorizedError('Expired', 401));
  await drain();
  expect(onUnauthorized).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(load()).toEqual(original);
});

it('D7: concurrent drains share their promise and coalesce into one extra pass', async () => {
  const { enqueue, drain, send, resolveOrderId } = fixture();
  enqueue('unresolved');
  enqueue();
  enqueue('two');
  resolveOrderId.mockImplementation(async id => id === 'unresolved' ? undefined : `store-${id}`);
  const joined: Promise<void>[] = [];
  send.mockImplementationOnce(async () => {
    enqueue('three');
    joined.push(drain(), drain());
  });
  const running = drain();
  await running;
  expect(joined).toHaveLength(2);
  for (const promise of joined) expect(promise).toBe(running);
  expect(send.mock.calls).toEqual(['store-one', 'store-two', 'store-three'].map(id => [id, address, undefined]));
  expect(resolveOrderId.mock.calls.filter(([id]) => id === 'unresolved')).toHaveLength(2);
});

it.each(['success', 'retry', 'surface'])('D8: a row enqueued during a %s send survives its write', async (result) => {
  const { enqueue, load, drain, send } = fixture();
  enqueue();
  send.mockImplementationOnce(async () => {
    enqueue('two');
    if (result === 'retry') throw new CustomerServiceError('network', 'Offline');
    if (result === 'surface') throw new Error('Unexpected');
  });
  await drain();
  expect(load()).toContainEqual({ saleId: 'two', email: address, queuedAt: 1000, nextAttemptAt: 0, attempts: 0, status: 'pending' });
  if (result === 'surface') expect(load()[0].lastError).toBe(RECEIPT_EMAIL_FAILED);
});

it('C1: classifies authentication, network, abort, transient HTTP, invalid and unknown errors', () => {
  expect(retryableReceiptEmailError(new ConnectorUnauthorizedError('Expired', 401))).toBe('unauthorized');
  expect(retryableReceiptEmailError(new ConnectorUnauthorizedError('Forbidden', 403))).toBe('surface');
  for (const status of [408, 423, 425, 429, 500, 503]) {
    expect(retryableReceiptEmailError(new CustomerServiceError('server', 'Busy', { status }))).toBe('retry');
  }
  expect(retryableReceiptEmailError(new CustomerServiceError('network', 'Offline'))).toBe('retry');
  expect(retryableReceiptEmailError(Object.assign(new Error(), { name: 'AbortError' }))).toBe('retry');
  for (const status of [400, 404]) {
    expect(retryableReceiptEmailError(new CustomerServiceError('invalid', 'Invalid', { status }))).toBe('surface');
  }
  for (const error of [new CustomerServiceError('server', 'Invalid', { status: 422 }), new CustomerServiceError('server', 'Unknown'),
    new Error('Unexpected'), null, { name: 'AbortError' }]) expect(retryableReceiptEmailError(error)).toBe('surface');
});

it('T1: a store that never answers defers the first row after 30 seconds, and a later pass sends both', async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn<typeof fetch>(() => new Promise(() => {}));
  vi.stubGlobal('fetch', fetchMock);
  const { enqueue, load, now, drain, send, onSent } = fixture();
  send.mockImplementation((id, email) =>
    emailReceipt({ connectorId: 'medusa', baseUrl, headers: {}, signal: new AbortController().signal }, id, email));
  enqueue();
  const [, second] = enqueue('two');
  void drain();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(load()).toEqual([{ ...pending, attempts: 1, nextAttemptAt: 31_000 }, second]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  fetchMock.mockImplementation(async () => new Response(null, { status: 202 }));
  now.mockReturnValue(31_000);
  await drain();
  expect(onSent.mock.calls.map(([row]) => row.saleId)).toEqual(['one', 'two']);
  expect(load()).toEqual([]);
});
