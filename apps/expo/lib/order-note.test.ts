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
  const noteSaved = vi.fn<(orderId: string, note: string | null) => void>();
  const edit = withNoteEdit(base, { baseUrl: 'https://store.test', token: 'jwt' }, fetchImpl, noteSaved);
  const save = (to: string, from = 'Ring') => edit.update(context, 'order/1', { field: 'customerNote', from, to });
  const saveAddress = (orderId = 'order/1') => edit.update(context, orderId, address);
  // Holds the next request until the test answers it.
  const hold = () => {
    let answer!: (response: Response) => void;
    fetchImpl.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    return (note: string | null) => answer(Response.json({ note }));
  };
  return { base, fetchImpl, edit, save, saveAddress, hold, noteSaved, read: () => edit.read(context, 'order/1') };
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
  it('has no note when its own read fails, although one is remembered', async () => {
    const { read, fetchImpl, noteSaved } = setup(json({ note: 'Ring' }));
    expect(await read()).toEqual({ ...open, customerNote: 'Ring' });
    fetchImpl.mockImplementation(json({}, 500));
    expect(await read()).toEqual(open);
    expect(noteSaved).not.toHaveBeenCalled();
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
  it.each([
    ['a read', json({ note: 'Ring' }), 'read', 'Ring'], ['a read of no note', json({ note: null }), 'read', ''],
    ['a saved note', json({ note: 'Knock' }), 'save', 'Knock'], ['a cleared note', json({ note: null }), 'save', ''],
    ['a conflict', json({ code: 'note_changed', note: 'Side door' }, 409), 'save', 'Side door'],
    ['the save of another field', json({ note: 'Ring' }), 'saveAddress', 'Ring'],
  ] as const)('keeps the note of %s when the note cannot be read, for that order only', async (_name, answer, step, customerNote) => {
    const { [step]: first, saveAddress, fetchImpl, base } = setup(answer);
    await first('order/1');
    fetchImpl.mockImplementation(json({}, 500));
    expect(await saveAddress()).toEqual({ status: 'saved', snapshot: { ...open, customerNote } });
    expect(await saveAddress('order/2')).toEqual({ status: 'saved', snapshot: open });
    base.update.mockResolvedValue({ status: 'saved', snapshot: canceled });
    expect(await saveAddress()).toMatchObject({ snapshot: { readOnly: { customerNote: { ...readOnlyNote.readOnly.customerNote, value: customerNote } } } });
  });
  it('keeps the note when its read times out', async () => {
    vi.useFakeTimers();
    const { read, saveAddress, hold } = setup(json({ note: 'Ring' }));
    await read();
    hold();
    const saved = saveAddress();
    await vi.advanceTimersByTimeAsync(8000);
    expect(await saved).toEqual({ status: 'saved', snapshot: { ...open, customerNote: 'Ring' } });
  });
  it.each(['before the save was sent', 'while the save was out'])('a note read sent %s and answering after it does not bring the old note back', async when => {
    const { save, saveAddress, hold, fetchImpl } = setup(json({}, 500));
    let answerRead!: ReturnType<typeof hold>, saving!: ReturnType<typeof saveAddress>;
    const readFirst = when.startsWith('before');
    if (readFirst) { answerRead = hold(); saving = saveAddress(); }
    const answerSave = hold(), noteSaving = save('Knock');
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(readFirst ? 2 : 1));
    if (!readFirst) { answerRead = hold(); saving = saveAddress(); }
    answerSave('Knock');
    await noteSaving;
    answerRead('Ring');
    expect(await saving).toEqual({ status: 'saved', snapshot: { ...open, customerNote: 'Knock' } });
    expect(await saveAddress()).toEqual({ status: 'saved', snapshot: { ...open, customerNote: 'Knock' } });
    // A read sent after the save replaces it.
    fetchImpl.mockImplementationOnce(json({ note: 'Bell' }));
    expect(await saveAddress()).toMatchObject({ snapshot: { customerNote: 'Bell' } });
  });
  it('an earlier save that answers last does not replace the later one', async () => {
    const { save, saveAddress, hold, fetchImpl, noteSaved } = setup(json({}, 500));
    const answerFirst = hold(), first = save('Knock');
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    fetchImpl.mockImplementationOnce(json({ note: 'Bell' }));
    await save('Bell', 'Knock');
    answerFirst('Knock');
    await first;
    expect(noteSaved.mock.calls).toEqual([['order/1', 'Bell'], ['order/1', 'Bell']]);
    expect(await saveAddress()).toMatchObject({ snapshot: { customerNote: 'Bell' } });
  });
});

describe('update of the note', () => {
  it.each([[' Knock ', 'Ring', { note: 'Knock', expectedNote: 'Ring' }], [' ', 'Ring', { note: null, expectedNote: 'Ring' }],
    ['Knock', '', { note: 'Knock', expectedNote: null }]])('sends %j over %j once', async (to, from, body) => {
    const { save, fetchImpl, noteSaved } = setup(json({ orderId: 'order/1', note: body.note }));
    let resolved = false;
    noteSaved.mockImplementation(() => expect(resolved).toBe(false));
    expect(await save(to, from).finally(() => { resolved = true; })).toEqual({ status: 'saved', snapshot: { ...open, customerNote: body.note ?? '' } });
    expect(noteSaved).toHaveBeenCalledExactlyOnceWith('order/1', body.note);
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
    const { save, noteSaved } = setup(json(body, code));
    expect(await save('Knock')).toEqual(result);
    expect(noteSaved).not.toHaveBeenCalled();
  });
  it('401 is the connector\'s unauthorized error', async () => {
    await expect(setup(json({}, 401)).save('Knock')).rejects.toEqual(new ConnectorUnauthorizedError('Medusa rejected the credentials (HTTP 401)', 401));
  });
  it.each([['a 500', json({}, 500)], ['a dropped connection', () => Promise.reject(new Error('down'))],
    ['an unknown 409', json({ code: 'other', note: 'Ring' }, 409)], ['a 200 without a note', json({})]])('rejects on %s after one POST', async (_name, answer) => {
    const { save, fetchImpl, noteSaved } = setup(answer);
    await expect(save('Knock')).rejects.toThrow();
    expect(noteSaved).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
