export function foldText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Whether every word of the query is in some field. As in WCPOS v2, words are cut at spaces and control characters and
 * lose the punctuation and symbols around them, not inside. A blank query matches all; punctuation alone, nothing. */
export function matchesWords(query: string, fields: readonly (string | null | undefined)[]): boolean {
  const typed = foldText(query).split(/[\p{Z}\p{C}]+/u).filter(Boolean);
  if (!typed.length) return true;
  const words = typed.map((word) => word.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, '')).filter(Boolean);
  if (!words.length) return false;
  const folded = fields.map((field) => foldText(field ?? ''));
  return words.every((word) => folded.some((field) => field.includes(word)));
}
