import { useLayoutEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { Session } from './session';

export type Owner = Pick<Session, 'baseUrl' | 'email'>;
let kept: (Owner & { fields: Map<string, unknown> }) | undefined;

export function clearAreaState() {
  kept = undefined;
}

/** What this login keeps per area; replaced for another login, so an old screen can't write into the next cashier's choices. */
export function areaFields(session: Owner | null): Map<string, unknown> | undefined {
  if (session && (kept?.baseUrl !== session.baseUrl || kept.email !== session.email)) {
    kept = { baseUrl: session.baseUrl, email: session.email, fields: new Map() };
  }
  return session ? kept?.fields : undefined;
}

export function useAreaState<T>(session: Owner | null, key: string, initial: T, restore?: (saved: T) => T): [T, Dispatch<SetStateAction<T>>] {
  const fields = areaFields(session);
  const read = () => {
    if (!fields?.has(key)) return initial;
    const saved = fields.get(key) as T;
    // Relative dates must be current before the screen reads any figures.
    return restore ? restore(saved) : saved;
  };
  const [source, setSource] = useState({ fields, key });
  const [value, setValue] = useState<T>(read);
  if (source.fields !== fields || source.key !== key) {
    setSource({ fields, key });
    setValue(read);
  }
  // Let React apply batched updates before saving the committed value.
  useLayoutEffect(() => { fields?.set(key, value); }, [fields, key, value]);
  return [value, setValue];
}
