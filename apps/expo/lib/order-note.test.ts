import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError, type OrderEdit, type OrderEditSnapshot } from '@tallyui/core';
import { withNoteEdit } from './order-note';

const context = { connectorId: 'medusa', baseUrl: 'https://store.test', headers: {} };
const status = (value: string) => ({ status: { value: { value, label: value, options: [] }, reason: 'Read only' } });
const open: OrderEditSnapshot = { billingAddress: { city: 'Paris' }, readOnly: status('completed') };
const canceled: OrderEditSnapshot = { readOnly: status('canceled') };
const readOnlyNote = { ...canceled, readOnly: { ...canceled.readOnly, customerNote: { value: 'Ring', reason: "Canceled orders can't be edited" } } };
const headers = { Authorization: 'Bearer jwt', 'Content-Type': 'application/json' };
const url = 'https://store.test/tally/v1/orders/order%2F1/note';
function setup(answer: () => Promise<Response>, snapshot: OrderEditSnapshot | null = open) {
  const base = { fields: ['billingAddress', 'status'] as const, read: vi.fn<OrderEdit['read']>().mockResolvedValue(snapshot),
    update: vi.fn<OrderEdit['update']>().mockResolvedValue({ status: 'saved', snapshot: open }) };
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(answer);
  const edit = withNoteEdit(base, { baseUrl: 'https://store.test', token: 'jwt' }, fetchImpl);
  const save = (to: string, from = 'Ring') => edit.update(context, 'order/1', { field: 'customerNote', from, to });
  return { base, fetchImpl, edit, save, read: () => edit.read(context, 'order/1') };
}
const json = (body: unknown, code = 200) => async () => Response.json(body, { status: code });
const address = { field: 'billingAddress', from: { city: 'Paris' }, to: { city: 'Nice' } } as const;
afterEach(() => vi.useRealTimers());

describe('read', () => {
  it('adds the note, and its field, to what the connector read', async () => {
    const { base, edit, read, fetchImpl } = setup(json({ orderId: 'order/1', note: 'Ring' }));
    expect(edit.fields).toEqual(['billingAddress', 'status', 'customerNote']);
    expect(await read()).toEqual({ ...open, customerNote: 'Ring' });
    expect(base.read).toHaveBeenCalledExactlyOnceWith(context, 'order/1');
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(url, { method: 'GET', headers, signal: expect.any(AbortSignal) });
  });
  it.each([['no note as empty text', null, open, { ...open, customerNote: '' }],
    ['the note of a canceled order read-only', 'Ring', canceled, readOnlyNote]])('reads %s', async (_name, note, snapshot, result) => {
    expect(await setup(json({ note }), snapshot).read()).toEqual(result);
  });
  it.each([['403', json({ code: 'forbidden' }, 403)], ['a dropped connection', () => Promise.reject(new Error('down'))],
    ['a 200 without a note', json({})]])('adds nothing on %s', async (_name, answer) => {
    expect(await setup(answer).read()).toEqual(open);
  });
  it('stops waiting for the note after 8 seconds', async () => {
    vi.useFakeTimers();
    const { read, fetchImpl } = setup(() => new Promise(() => {})), done = vi.fn();
    void read().then(done);
    await vi.advanceTimersByTimeAsync(7999);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledExactlyOnceWith(open);
    expect(fetchImpl.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
  it('keeps the connector\'s null and its rejection', async () => {
    expect(await setup(json({ note: 'Ring' }), null).read()).toBeNull();
    const { base, read } = setup(json({ note: 'Ring' }));
    base.read.mockRejectedValue(new Error('down'));
    await expect(read()).rejects.toThrow('down');
  });
});

describe('update of another field', () => {
  it('goes to the connector unchanged and gets the note again', async () => {
    const { base, edit } = setup(json({ note: 'Ring' }));
    expect(await edit.update(context, 'order/1', address)).toEqual({ status: 'saved', snapshot: { ...open, customerNote: 'Ring' } });
    expect(base.update).toHaveBeenCalledExactlyOnceWith(context, 'order/1', address);
  });
  it('is still saved when the note cannot be read, and a refusal stays as it is', async () => {
    const { base, edit } = setup(json({}, 500));
    expect(await edit.update(context, 'order/1', address)).toEqual({ status: 'saved', snapshot: open });
    base.update.mockResolvedValue({ status: 'refused', code: 'order_state' });
    expect(await edit.update(context, 'order/1', address)).toEqual({ status: 'refused', code: 'order_state' });
  });
});

describe('update of the note', () => {
  it.each([[' Knock ', 'Ring', { note: 'Knock', expectedNote: 'Ring' }], [' ', 'Ring', { note: null, expectedNote: 'Ring' }],
    ['Knock', '', { note: 'Knock', expectedNote: null }]])('sends %j over %j once', async (to, from, body) => {
    const { save, fetchImpl } = setup(json({ orderId: 'order/1', note: body.note }));
    expect(await save(to, from)).toEqual({ status: 'saved', snapshot: { ...open, customerNote: body.note ?? '' } });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(url, { method: 'POST', headers, body: JSON.stringify(body) });
  });
  it('takes 1000 characters after trimming and refuses 1001 without a request', async () => {
    const { save, fetchImpl, base } = setup(json({ note: 'x' }));
    expect(await save('x'.repeat(1001))).toEqual({ status: 'refused', code: 'invalid', message: 'A note can have at most 1000 characters.' });
    expect([fetchImpl.mock.calls.length, base.read.mock.calls.length]).toEqual([0, 0]);
    expect(await save(` ${'x'.repeat(1000)} `)).toMatchObject({ status: 'saved' });
  });
  it('sends nothing when the connector cannot read the order or no longer has it', async () => {
    const { save, base, fetchImpl } = setup(json({ note: 'Knock' }), null);
    expect(await save('Knock')).toEqual({ status: 'refused', code: 'not_found' });
    base.read.mockRejectedValue(new Error('down'));
    await expect(save('Knock')).rejects.toThrow('down');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it.each([
    [409, { code: 'note_changed', note: 'Side door' }, { status: 'conflict', snapshot: { ...open, customerNote: 'Side door' } }],
    [409, { code: 'order_canceled' }, { status: 'refused', code: 'order_state', message: "Canceled orders can't be edited" }],
    [400, { code: 'invalid' }, { status: 'refused', code: 'invalid' }],
    [403, { code: 'forbidden' }, { status: 'refused', code: 'forbidden', message: 'You do not have permission to edit orders.' }],
    [404, { code: 'order_not_found' }, { status: 'refused', code: 'not_found' }],
  ])('%i %j', async (code, body, result) => {
    expect(await setup(json(body, code)).save('Knock')).toEqual(result);
  });
  it('401 is the connector\'s unauthorized error', async () => {
    await expect(setup(json({}, 401)).save('Knock')).rejects.toEqual(new ConnectorUnauthorizedError('Medusa rejected the credentials (HTTP 401)', 401));
  });
  it.each([['a 500', json({}, 500)], ['a dropped connection', () => Promise.reject(new Error('down'))],
    ['an unknown 409', json({ code: 'other', note: 'Ring' }, 409)], ['a 200 without a note', json({})]])('rejects on %s after one POST', async (_name, answer) => {
    const { save, fetchImpl } = setup(answer);
    await expect(save('Knock')).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
