import { defaultStorage, type SessionStorage } from './session';

// What the device refused to save, by key (null: a refused remove). Kept until the app closes or reloads.
const held = new Map<string, string | null>();
// A new object for each refused write, so a second one starts the toast's time again; null shows no toast.
let notice: object | null = null;
const listeners = new Set<() => void>();
function setNotice(next: object | null) {
  notice = next;
  listeners.forEach((listener) => listener());
}

export const settingNotSaved = {
  get: () => notice,
  subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  clear: () => setNotice(null),
};

function write(key: string, value: string | null) {
  try {
    const device = defaultStorage();
    if (!device) throw new Error('This device has no storage.');
    if (value === null) device.removeItem(key);
    else device.setItem(key, value);
    held.delete(key);
  } catch (error) {
    console.warn('Could not save a setting on this device:', error);
    held.set(key, value);
    setNotice({});
  }
}

/** The device's storage for settings; a value it refuses works from memory instead of throwing in the press. */
export const heldSettings: SessionStorage = {
  getItem: (key) => held.has(key) ? held.get(key) ?? null : defaultStorage()?.getItem(key) ?? null,
  setItem: write,
  removeItem: (key) => write(key, null),
};

export function resetHeldSettingsForTests() {
  held.clear();
  setNotice(null);
}
