import { readFetch } from './limited-fetch';
import { authHeaders } from './pos-connector';
import type { Session } from './session';

/** Till names by device id, the id an order carries. */
export type RegisterNames = ReadonlyMap<string, string>;

/** The store's till names, or null when they couldn't be read. Only a refused sign-in is reported. */
export async function readRegisterNames(session: Pick<Session, 'baseUrl' | 'token'>, onUnauthorized: () => void,
  signal?: AbortSignal): Promise<RegisterNames | null> {
  try {
    const response = await readFetch(`${session.baseUrl}/tally/v1/register-names`, { headers: authHeaders(session.token), signal });
    if (response.status === 401 && !signal?.aborted) onUnauthorized();
    if (!response.ok) return null;
    const { registers } = await response.json() as { registers: { id: unknown; name: unknown }[] };
    const names = new Map<string, string>();
    for (const { id, name } of registers) {
      if (typeof id !== 'string' || typeof name !== 'string') return null;
      names.set(id, name);
    }
    return names;
  } catch {
    return null;
  }
}

/** How Orders names each till. Tills that share a name, in any case, get their short id behind it. */
export function registerLabels(ownId: string, ownName: string | null, names: RegisterNames | null): (id: string) => string {
  const named = new Map<string, string>();
  for (const [id, name] of names ?? []) named.set(id, name.trim());
  // Settings names this till; the store may still have its earlier name.
  named.set(ownId, ownName?.trim() ?? '');
  const tills = new Map<string, number>();
  for (const name of named.values()) tills.set(name.toLowerCase(), (tills.get(name.toLowerCase()) ?? 0) + 1);
  return (id) => {
    const name = named.get(id), short = id.slice(-6);
    if (!name) return id === ownId ? 'This till' : `Till ${short}`;
    return tills.get(name.toLowerCase())! > 1 ? `${name} (${short})` : name;
  };
}
