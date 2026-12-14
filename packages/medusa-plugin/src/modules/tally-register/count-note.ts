// TallyUI #1218: the closure count note limit is in Unicode code points.
export const MAX_COUNT_NOTE_CODE_POINTS = 1000

export function countNoteForStorage(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const cleaned = Array.from(value).filter(character => {
    const point = character.codePointAt(0)!
    return (point === 0x0a || point >= 0x20) && !(point >= 0x7f && point <= 0x9f)
      && !(point >= 0xd800 && point <= 0xdfff)
  }).join('').trim()
  return Array.from(cleaned).slice(0, MAX_COUNT_NOTE_CODE_POINTS).join('').trimEnd() || null
}
