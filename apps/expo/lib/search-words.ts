export function foldText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

export function matchesWords(query: string, fields: readonly (string | null | undefined)[]): boolean {
  const words = foldText(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const folded = fields.map((field) => foldText(field ?? ''));
  return words.every((word) => folded.some((field) => field.includes(word)));
}
