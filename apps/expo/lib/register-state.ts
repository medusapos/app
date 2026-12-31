import type { RegisterPickerRegister } from '@tallyui/components';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

export type RegisterState = Pick<RegisterPickerRegister, 'status' | 'lastClosure'>;

/** The store's state of one register for its picker row; null when it can't be told (never seen, refused, offline, unreadable). */
export async function fetchRegisterState(session: Session, registerId: string, fetchImpl = globalThis.fetch): Promise<RegisterState | null> {
  try {
    const response = await fetchImpl(`${session.baseUrl}/tally/v1/registers/${encodeURIComponent(registerId)}`,
      { headers: authHeaders(session.token) });
    if (!response.ok) return null;
    const { counters, session: held } = await response.json();
    // The store always sends the counters: a body without them is not its answer.
    if (typeof counters !== 'object' || counters === null) return null;
    const status = held === undefined ? 'closed' : held?.status;
    if (status === 'open' || status === 'counting') return { status };
    if (status !== 'closed') return null;
    const number = counters.lastClosureNumber;
    return Number.isSafeInteger(number) && number > 0 ? { status, lastClosure: { number } } : { status };
  } catch { return null; }
}
