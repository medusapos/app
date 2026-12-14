import { countNoteForStorage } from '../count-note'

it('keeps line feeds, strips other control characters, C1 controls and lone surrogates, and trims', () => {
  expect(countNoteForStorage(' \ta\u0000\u0007\u001f\r\nb\u007f\u0085\u009f\ud800c\udfff ')).toBe('a\nbc')
})

it('cuts to 1000 code points counting an emoji as one, then trims the end', () => {
  const prefix = '😀' + 'a'.repeat(998)
  expect(countNoteForStorage('  ' + prefix + 'bc')).toBe(prefix + 'b')
  expect(countNoteForStorage(prefix + ' c')).toBe(prefix)
})

it('returns null for a non-string or a note with nothing left', () => {
  for (const value of [undefined, null, 123, '', '\u0007 \n\ud800']) expect(countNoteForStorage(value)).toBeNull()
})
