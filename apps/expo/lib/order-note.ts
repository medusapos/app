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

/**
 * Add the order's note to the connector's order edit, through the plugin's note route. A save is sent once, never retried.
 * `onNoteSaved` is told each note the store confirms, before that save resolves.
 */
export function withNoteEdit(base: OrderEdit, session: Pick<Session, 'baseUrl' | 'token'>, fetchImpl = globalThis.fetch,
  onNoteSaved?: (orderId: string, note: string | null) => void): OrderEdit {
  // The last note the store gave for each order. `after`: only a request sent later than this may replace it.
  // `saved`: when the last confirmed save was sent, so of two saves the later sent one stays.
  const known = new Map<string, { note: string | null; after: number; saved: number }>();
  let requests = 0;
  /** Remembers an answer unless a later one is known, and gives the note that is known now. */
  const remember = (orderId: string, note: string | null, sent: number, isSave = false): string | null => {
    const last = known.get(orderId) ?? { note, after: 0, saved: 0 };
    // A read sent while a save was still out may hold the note from before it, so a save counts from its answer.
    const next = isSave ? (sent > last.saved ? { note, after: ++requests, saved: sent } : last)
      : sent > last.after ? { ...last, note, after: sent } : last;
    known.set(orderId, next);
    return next.note;
  };
  const request = (orderId: string, init: RequestInit) => fetchImpl(`${session.baseUrl}/tally/v1/orders/${encodeURIComponent(orderId)}/note`,
    { ...init, headers: { ...authHeaders(session.token), 'Content-Type': 'application/json' } });
  // Never rejects: undefined when the note could not be read.
  const readNote = async (orderId: string): Promise<string | null | undefined> => {
    const sent = ++requests;
    const controller = new AbortController();
    let timer!: ReturnType<typeof setTimeout>;
    const timeout = new Promise<undefined>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(undefined); }, NOTE_READ_TIMEOUT_MS);
    });
    const read = request(orderId, { method: 'GET', signal: controller.signal })
      .then(async response => response.status === 200 ? noteOf(await response.json()) : undefined).catch(() => undefined);
    const note = await Promise.race([read, timeout]).finally(() => clearTimeout(timer));
    if (note !== undefined) remember(orderId, note, sent);
    return note;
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
      if (result.status === 'refused') return result;
      await note;
      // The form replaces its whole snapshot: without the note, its row and any text typed there would go.
      return { ...result, snapshot: withNote(result.snapshot, known.get(orderId)?.note) };
    }
    const text = change.to.trim();
    if (text.length > ORDER_NOTE_MAX) return { status: 'refused', code: 'invalid', message: `A note can have at most ${ORDER_NOTE_MAX} characters.` };
    const snapshot = await base.read(context, orderId);
    if (!snapshot) return { status: 'refused', code: 'not_found' };
    const sent = ++requests;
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
    const saved = response.status === 200;
    const latest = remember(orderId, note, sent, saved);
    if (saved) onNoteSaved?.(orderId, latest);
    return { status: saved ? 'saved' : 'conflict', snapshot: withNote(snapshot, note) };
  } };
}
