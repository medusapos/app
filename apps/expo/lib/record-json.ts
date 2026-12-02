// The JSON tab is a support view and must never show a credential.
export function recordJson(record: unknown): string {
  return JSON.stringify(record, (key, value) => key.startsWith('_') || /token|secret|password/i.test(key) ? undefined : value, 2);
}
