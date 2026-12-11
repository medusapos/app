import { parseReaderSettings } from '../../../modules/tally-terminal/reader-settings'
import { bodyFromForm, formFromSettings, formProblem, savedMessage, type ReaderForm, type Settings } from '../reader-form'

const empty = { allowed: [], defaultReaderId: '', lock: false }
const unset = { readerIds: null, defaultReaderId: null, lockToDefault: false }
const needsDefault = 'Locking needs a default reader.'
const notAllowed = 'Pick a default reader from the allowed readers.'
const tooMany = 'Allow at most 50 readers, or tick none to allow every reader.'

describe('reader form', () => {
  it('distinguishes a save from a reset in the success message', () => {
    expect(savedMessage('PUT')).toBe('Card reader settings saved')
    expect(savedMessage('DELETE')).toBe('Using the plugin options')
  })

  it('starts empty without settings', () => {
    expect(formFromSettings(null)).toStrictEqual(empty)
  })

  it.each<[Settings, ReaderForm]>([
    [unset, empty],
    [{ ...unset, readerIds: ['b', 'a'] }, { ...empty, allowed: ['b', 'a'] }],
    [{ ...unset, defaultReaderId: 'b' }, { ...empty, defaultReaderId: 'b' }],
    [{ ...unset, lockToDefault: true }, { ...empty, lock: true }],
  ])('maps settings %p', (settings, form) => {
    expect(formFromSettings(settings)).toStrictEqual(form)
  })

  it.each<[string[], string, boolean, object, string | null]>([
    [[], '', false, {}, null],
    [[], '', true, {}, needsDefault],
    [[], 'a', false, { defaultReaderId: 'a' }, null],
    [[], 'a', true, { defaultReaderId: 'a', lockToDefault: true }, null],
    [['a', 'b'], '', false, { readerIds: ['a', 'b'] }, null],
    [['a', 'b'], '', true, { readerIds: ['a', 'b'] }, needsDefault],
    [['a', 'b'], 'a', false, { readerIds: ['a', 'b'], defaultReaderId: 'a' }, null],
    [['a', 'b'], 'a', true, { readerIds: ['a', 'b'], defaultReaderId: 'a', lockToDefault: true }, null],
  ])('builds the body for %p, %p, lock=%p', (allowed, defaultReaderId, lock, expected, problem) => {
    const form = { allowed, defaultReaderId, lock }
    const body = bodyFromForm(form)
    expect(body).toStrictEqual(expected)
    expect(formProblem(form)).toBe(problem)
    expect(parseReaderSettings(body)).toStrictEqual({ ok: true, settings: expected })
  })

  it.each<[ReaderForm, string, string]>([
    [{ ...empty, allowed: Array.from({ length: 51 }, (_, index) => String(index)), defaultReaderId: 'missing' },
      tooMany, 'readerIds must contain at most 50 non-empty strings of at most 255 characters.'],
    [{ ...empty, allowed: ['a'], defaultReaderId: 'b' }, notAllowed, 'defaultReaderId is not in readerIds.'],
  ])('reports the first problem with a rejected body: %p', (form, message, rejection) => {
    expect(parseReaderSettings(bodyFromForm(form))).toStrictEqual({ ok: false, problem: rejection })
    expect(formProblem(form)).toBe(message)
  })
})
