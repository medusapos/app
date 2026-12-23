import { ConnectorUnauthorizedError, ORDER_NOTE_MAX, type OrderEdit, type OrderEditSnapshot } from '@tallyui/core';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

// Shorter than TallyUI's 15 s limit so a hung note route never fails an address read or save.
export const NOTE_READ_TIMEOUT_MS = 8000;
const CANCELED = "Canceled orders can't be edited";

/** The snapshot with the store's note, read-only on a canceled order; `undefined` (not read) adds nothing. */
function withNote(snapshot: OrderEditSnapshot, note: string | null | undefined): OrderEditSnapshot {
  if (note === undefined) return snapshot;
  const value = note ?? '';
  return snapshot.readOnly?.status?.value.value === 'canceled'
    ? { ...snapshot, readOnly: { ...snapshot.readOnly, customerNote: { value, reason: CANCELED } } }
    : { ...snapshot, customerNote: value };
}
const noteOf = (body: { note?: unknown } | null): string | null | undefined =>
  body && (typeof body.note === 'string' || body.note === null) ? body.note : undefined;

/** Add the order's note to the connector's order edit, through the plugin's note route. A save is sent once, never retried. */
export function withNoteEdit(base: OrderEdit, session: Pick<Session, 'baseUrl' | 'token'>, fetchImpl = globalThis.fetch): OrderEdit {
  const request = (orderId: string, init: RequestInit) => fetchImpl(`${session.baseUrl}/tally/v1/orders/${encodeURIComponent(orderId)}/note`,
    { ...init, headers: { ...authHeaders(session.token), 'Content-Type': 'application/json' } });
  // Never rejects: undefined when the note could not be read.
  const readNote = (orderId: string): Promise<string | null | undefined> => {
    const controller = new AbortController();
    let timer!: ReturnType<typeof setTimeout>;
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(undefined); }, NOTE_READ_TIMEOUT_MS);
    });
    const read = request(orderId, { method: 'GET', signal: controller.signal })
      .then(async response => response.status === 200 ? noteOf(await response.json()) : undefined).catch(() => undefined);
    return Promise.race([read, timeout]).finally(() => clearTimeout(timer));
  };
  return { fields: [...base.fields, 'customerNote'], async read(context, orderId) {
    const note = readNote(orderId);
    const snapshot = await base.read(context, orderId);
    return snapshot && withNote(snapshot, await note);
  }, async update(context, orderId, change) {
    if (change.field !== 'customerNote') {
      // Beside the save, not after it: together they could pass TallyUI's limit and report a saved address as failed.
      const note = readNote(orderId);
      const result = await base.update(context, orderId, change);
      return result.status === 'refused' ? result : { ...result, snapshot: withNote(result.snapshot, await note) };
    }
    const text = change.to.trim();
    if (text.length > ORDER_NOTE_MAX) return { status: 'refused', code: 'invalid', message: `A note can have at most ${ORDER_NOTE_MAX} characters.` };
    const snapshot = await base.read(context, orderId);
    if (!snapshot) return { status: 'refused', code: 'not_found' };
    const response = await request(orderId, { method: 'POST', body: JSON.stringify({ note: text || null, expectedNote: change.from || null }) });
    if (response.status === 400) return { status: 'refused', code: 'invalid' };
    if (response.status === 401) throw new ConnectorUnauthorizedError('Medusa rejected the credentials (HTTP 401)', 401);
    if (response.status === 403) return { status: 'refused', code: 'forbidden', message: 'You do not have permission to edit orders.' };
    if (response.status === 404) return { status: 'refused', code: 'not_found' };
    if (response.status !== 200 && response.status !== 409) throw new Error(`Order note: HTTP ${response.status}`);
    const body = await response.json();
    if (response.status === 409 && body?.code === 'order_canceled') return { status: 'refused', code: 'order_state', message: CANCELED };
    const note = noteOf(body);
    if (note === undefined || (response.status === 409 && body.code !== 'note_changed')) throw new Error('Order note: unexpected response');
    return { status: response.status === 200 ? 'saved' : 'conflict', snapshot: withNote(snapshot, note) };
  } };
}
