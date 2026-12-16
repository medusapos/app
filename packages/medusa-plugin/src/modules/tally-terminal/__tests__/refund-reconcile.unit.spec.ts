import { rotateRefundCandidates } from '../refund-reconcile'

it('covers all 60 sorted candidates over two consecutive 50-payment slots', () => {
  const candidates = Array.from({ length: 60 }, (_, index) => `pi_${String(index).padStart(2, '0')}`)
  const first = rotateRefundCandidates(candidates, new Date(0))
  const second = rotateRefundCandidates(candidates, new Date(15 * 60_000))
  expect(first).toEqual(candidates.slice(0, 50))
  expect(second).toEqual([...candidates.slice(50), ...candidates.slice(0, 40)])
  expect(new Set([...first, ...second])).toEqual(new Set(candidates))
})
