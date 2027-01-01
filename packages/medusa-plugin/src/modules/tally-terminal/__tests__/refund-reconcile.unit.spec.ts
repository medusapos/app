import { refundNoteToAppend, rotateRefundCandidates } from '../refund-reconcile'

it('covers all 60 sorted candidates over two consecutive 50-payment slots', () => {
  const candidates = Array.from({ length: 60 }, (_, index) => `pi_${String(index).padStart(2, '0')}`)
  const first = rotateRefundCandidates(candidates, new Date(0))
  const second = rotateRefundCandidates(candidates, new Date(15 * 60_000))
  expect(first).toEqual(candidates.slice(0, 50))
  expect(second).toEqual([...candidates.slice(50), ...candidates.slice(0, 40)])
  expect(new Set([...first, ...second])).toEqual(new Set(candidates))
})

describe('refundNoteToAppend', () => {
  const at = new Date(15 * 60_000)
  const mismatch = { paymentId: 'pay_1', paymentIntentId: 'pi_1', stripeMinor: 0, medusaMinor: 400, kind: 'stripe_less' } as const
  const match = { ...mismatch, stripeMinor: 400, kind: 'match' } as const
  const flagged = { ...mismatch, at: new Date(0) }, settled = { ...match, at: new Date(0) }

  it('skips a match with no previous entry', () => {
    expect(refundNoteToAppend([], match, at)).toBeNull()
  })
  it('notes a first mismatch', () => {
    expect(refundNoteToAppend([], mismatch, at)).toEqual({ ...mismatch, at })
  })
  it('skips the same mismatch', () => {
    expect(refundNoteToAppend([flagged], mismatch, at)).toBeNull()
  })
  it('settles a mismatch', () => {
    expect(refundNoteToAppend([flagged], match, at)).toEqual({ ...match, at })
  })
  it('skips a match after a settle', () => {
    expect(refundNoteToAppend([flagged, settled], match, at)).toBeNull()
  })
  it('notes the same mismatch again after a settle', () => {
    expect(refundNoteToAppend([flagged, settled], mismatch, at)).toEqual({ ...mismatch, at })
  })
  it('ignores a later entry for another payment', () => {
    expect(refundNoteToAppend([flagged, { ...settled, paymentId: 'pay_2' }], match, at)).toEqual({ ...match, at })
  })
  const resolved = { ...flagged, resolved: 'refund_failed', resolvedAt: new Date(60_000).toISOString() }
  it('notes the same mismatch again after the latest entry was resolved', () => {
    expect(refundNoteToAppend([resolved], mismatch, at)).toEqual({ ...mismatch, at })
  })
  it('notes other figures after the latest entry was resolved', () => {
    expect(refundNoteToAppend([resolved], { ...mismatch, medusaMinor: mismatch.medusaMinor + 400 }, at)).toEqual({ ...mismatch, medusaMinor: mismatch.medusaMinor + 400, at })
  })
  it('notes the same mismatch after a resolved one while another payment has an open entry', () => {
    expect(refundNoteToAppend([resolved, { ...flagged, paymentId: 'pay_2' }], mismatch, at)).toEqual({ ...mismatch, at })
  })
  it('settles a resolved mismatch', () => {
    expect(refundNoteToAppend([resolved], match, at)).toEqual({ ...match, at })
  })
  it('skips a match after a resolved mismatch was settled', () => {
    expect(refundNoteToAppend([resolved, settled], match, at)).toBeNull()
  })
  it('skips the same mismatch when an open entry follows the resolved one', () => {
    expect(refundNoteToAppend([resolved, flagged], mismatch, at)).toBeNull()
  })
  it('ignores a resolved entry for another payment', () => {
    expect(refundNoteToAppend([flagged, { ...resolved, paymentId: 'pay_2' }], mismatch, at)).toBeNull()
  })
  it('ignores non-object entries', () => {
    expect(refundNoteToAppend([flagged, null, 'invalid'], match, at)).toEqual({ ...match, at })
  })
})
