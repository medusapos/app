import {
  PROTOCOL_HEADER, PROTOCOL_VERSION, type ServerTerminalAnswer, type ServerTerminalClient,
} from '@tallyui/core';
import { readFetch } from './limited-fetch';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

/** The store's readers as GET /tally/v1/terminal/readers lists them (ADR 0027 §3). */
export type TerminalReaders = {
  readers: { id: string; label: string; status: 'online' | 'offline'; default: boolean }[];
  defaultReader: string | null;
  lockToDefault: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function headers(token: string, json: boolean): Record<string, string> {
  return {
    ...authHeaders(token),
    ...(json ? { 'Content-Type': 'application/json' } : {}),
    [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
  };
}

/**
 * Collect returns HTTP 401/403/426 as refusals. They are not no-hold codes, so TallyUI's driver holds the leg as unknown.
 * Status, find and cancel throw on all HTTP errors, as does collect on other non-2xx responses. Network errors and malformed answers also throw.
 */
export function createTerminalClient(session: Pick<Session, 'baseUrl' | 'token'>,
  fetchImpl: typeof fetch = globalThis.fetch): ServerTerminalClient {
  const call = async (path: string, init: RequestInit): Promise<ServerTerminalAnswer> => {
    const response = await fetchImpl(`${session.baseUrl}/tally/v1/terminal/${path}`, init);
    if (path === 'collect' && [401, 403, 426].includes(response.status)) {
      return { ok: false, code: `http_${response.status}`, retryable: false };
    }
    if (!response.ok) throw new Error(`The store's terminal ${path.split('?')[0]} answered HTTP ${response.status}.`);
    const body: unknown = await response.json();
    if (!isRecord(body) || typeof body.ok !== 'boolean') throw new Error(`The store's terminal ${path.split('?')[0]} answered no terminal answer.`);
    return body as ServerTerminalAnswer;
  };
  const post = (path: string, body: object) =>
    call(path, { method: 'POST', headers: headers(session.token, true), body: JSON.stringify(body) });
  return {
    collect: (request) => post('collect', request),
    status: ({ clientPaymentId, paymentIntentId }) => call(
      `status?${new URLSearchParams({ clientPaymentId, paymentIntentId }).toString()}`,
      { method: 'GET', headers: headers(session.token, false) },
    ),
    find: (clientPaymentId) => call(
      `find?${new URLSearchParams({ clientPaymentId }).toString()}`,
      { method: 'GET', headers: headers(session.token, false) },
    ),
    cancel: ({ clientPaymentId, paymentIntentId }) => post('cancel', { clientPaymentId, paymentIntentId }),
  };
}

/** One read of the store's readers; `null` on any failure (offline, a non-2xx, a refusal body, a malformed list). */
export async function fetchTerminalReaders(session: Pick<Session, 'baseUrl' | 'token'>,
  fetchImpl: typeof fetch = readFetch): Promise<TerminalReaders | null> {
  try {
    const response = await fetchImpl(`${session.baseUrl}/tally/v1/terminal/readers`,
      { method: 'GET', headers: headers(session.token, false) });
    if (!response.ok) return null;
    const body: unknown = await response.json();
    if (!isRecord(body) || !Array.isArray(body.readers)) return null;
    const readers = body.readers.filter((reader): reader is Record<string, unknown> & { id: string } =>
      isRecord(reader) && typeof reader.id === 'string' && reader.id.length > 0)
      .map((reader) => ({
        id: reader.id,
        label: typeof reader.label === 'string' && reader.label.trim() ? reader.label : reader.id,
        status: reader.status === 'online' ? 'online' as const : 'offline' as const,
        default: reader.default === true,
      }));
    return {
      readers,
      defaultReader: typeof body.defaultReader === 'string' ? body.defaultReader : null,
      lockToDefault: body.lockToDefault === true,
    };
  } catch {
    return null;
  }
}
