import { useCallback, useEffect, useState } from 'react';
import type { SessionStorage } from './session';

const PREFIX = 'medusapos.close-reminder.';
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
// v2 default: docs/versioned_docs/version-2.x/settings/wp-admin/registers.mdx:78-86.
export const DEFAULT_CLOSE_REMINDER = '17:30';

export function loadCloseReminder(storage: SessionStorage | null, baseUrl: string): string | null {
  try {
    const time = storage?.getItem(PREFIX + baseUrl);
    return time && TIME.test(time) ? time : null;
  } catch { return null; }
}

export function saveCloseReminder(storage: SessionStorage | null, baseUrl: string, time: string | null): void {
  if (time === null) storage?.removeItem(PREFIX + baseUrl);
  else {
    if (!TIME.test(time)) throw new Error('Enter a time as HH:MM, for example 17:30.');
    storage?.setItem(PREFIX + baseUrl, time);
  }
}

const listeners = new Set<() => void>();

export function useCloseReminder(storage: SessionStorage | null, baseUrl: string) {
  const [closeAt, setCloseAt] = useState(() => loadCloseReminder(storage, baseUrl));
  useEffect(() => {
    const reload = () => setCloseAt(loadCloseReminder(storage, baseUrl));
    reload(); listeners.add(reload);
    return () => { listeners.delete(reload); };
  }, [storage, baseUrl]);
  const save = useCallback((time: string | null) => {
    saveCloseReminder(storage, baseUrl, time); listeners.forEach((listener) => listener());
  }, [storage, baseUrl]);
  return { closeAt, save };
}
