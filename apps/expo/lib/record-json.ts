// The JSON tab is a support view and must never show a credential.
export function redactRecord(record: unknown): unknown {
  const json = JSON.stringify(record, (key, value) => key.startsWith('_') || /token|secret|password/i.test(key) ? undefined : value);
  return json === undefined ? undefined : JSON.parse(json);
}

export function recordJson(record: unknown): string {
  return JSON.stringify(redactRecord(record), null, 2);
}
