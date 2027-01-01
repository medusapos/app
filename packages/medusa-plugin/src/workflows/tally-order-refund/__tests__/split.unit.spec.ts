import { givenBack, splitRefund, type SplitEntry, type TillTender } from '../split'

const cardAndCash = [{ id: 'pay-card', method: 'card', amountMinor: 3000 }, { method: 'cash', amountMinor: 2000 }]

describe('splitRefund (ADR 0026 decision 4)', () => {
  it.each([['capMinor caps a card tender\'s share', 120, { card: 120, cash: 380 }],
    ['capMinor 0 sends the share to cash', 0, { cash: 500 }]] as const)('%s', (_, capMinor, byMethod) => {
    const tenders = [{ ...cardAndCash[0], capMinor }, cardAndCash[1]]
    expect(splitRefund({ orderId: 'order', tenders, earlier: [], totalMinor: 500, destination: 'original_method' }).byMethod).toEqual(byMethod)
  })

  it.each(['cash', 'original_method'] as const)('ignores methodId cash on an external tender for %s refunds', destination => {
    const tenders = [{ id: 'a', method: 'cash', amountMinor: 500 }, { id: 'b', method: 'external', amountMinor: 700 }]
    const input = { orderId: 'o', tenders, earlier: [], totalMinor: 900, destination }
    const external = { ...tenders[1], methodId: 'cash' }
    expect(splitRefund({ ...input, tenders: [tenders[0], external] })).toEqual(splitRefund(input))
  })

  it('S1: card 3000 + cash 2000 refunded in full to the original methods', () => {
    expect(splitRefund({ orderId: 'order_1', tenders: cardAndCash, earlier: [], totalMinor: 5000, destination: 'original_method' })).toEqual({
      refunds: [{ paymentId: 'pay-card', method: 'card', totalMinor: 3000 }, { paymentId: 'order_1:1', method: 'cash', totalMinor: 2000 }],
      byMethod: { card: 3000, cash: 2000 },
    })
  })

  it('takes non-cash tenders first in the order taken, then cash', () => {
    const tenders = [{ method: 'cash', amountMinor: 1000 }, { id: 'a', method: 'card', amountMinor: 500 }, { id: 'b', method: 'external', amountMinor: 700 }]
    expect(splitRefund({ orderId: 'o', tenders, earlier: [], totalMinor: 1500, destination: 'original_method' })).toEqual({
      refunds: [{ paymentId: 'a', method: 'card', totalMinor: 500 }, { paymentId: 'b', method: 'external', totalMinor: 700 },
        { paymentId: 'o:0', method: 'cash', totalMinor: 300 }],
      byMethod: { card: 500, external: 700, cash: 300 },
    })
  })

  it('S2: a cash tender that gave change refunds at most its amountMinor', () => {
    const tenders = [{ id: 'c', method: 'cash', amountMinor: 2000, tenderedMinor: 5000, changeMinor: 3000 }]
    const split = splitRefund({ orderId: 'o', tenders, earlier: [], totalMinor: 2000, destination: 'original_method' })
    expect(split).toEqual({ refunds: [{ paymentId: 'c', method: 'cash', totalMinor: 2000 }], byMethod: { cash: 2000 } })
  })

  it('S3: after a full refund no tender has anything left', () => {
    const first = splitRefund({ orderId: 'order_1', tenders: cardAndCash, earlier: [], totalMinor: 5000, destination: 'original_method' })
    const second = splitRefund({ orderId: 'order_1', tenders: cardAndCash, earlier: first.refunds, totalMinor: 100, destination: 'original_method' })
    expect(second.refunds.filter(entry => entry.paymentId === 'pay-card' || entry.paymentId === 'order_1:1')).toEqual([])
    expect(splitRefund({ orderId: 'order_1', tenders: cardAndCash, earlier: first.refunds, totalMinor: 0, destination: 'original_method' }))
      .toEqual({ refunds: [], byMethod: {} })
  })

  it('S4: destination cash puts the whole total on cash for a card sale', () => {
    expect(splitRefund({ orderId: 'o', tenders: [{ id: 'card', method: 'card', amountMinor: 4000 }], earlier: [], totalMinor: 4000, destination: 'cash' }))
      .toEqual({ refunds: [{ paymentId: 'o:cash', method: 'cash', totalMinor: 4000 }], byMethod: { cash: 4000 } })
  })

  it('a card sale refunded to the original method with nothing left on the card falls back to a cash entry', () => {
    const tenders = [{ id: 'card', method: 'card', amountMinor: 1000 }]
    expect(splitRefund({ orderId: 'o', tenders, earlier: [{ paymentId: 'card', method: 'card', totalMinor: 800 }], totalMinor: 500,
      destination: 'original_method' })).toEqual({ refunds: [{ paymentId: 'card', method: 'card', totalMinor: 200 },
      { paymentId: 'o:cash', method: 'cash', totalMinor: 300 }], byMethod: { card: 200, cash: 300 } })
  })
})

describe('splitRefund with what the payment outside the reader has left (#2244)', () => {
  type Given = [id: string, minor: number]
  const typed = (minor: number, id = 'T') => ({ id, method: 'external', amountMinor: minor })
  const reader = (minor: number, id = 'R') => ({ id, method: 'external', amountMinor: minor, capMinor: minor })
  const drawer = (minor: number) => ({ id: 'C', method: 'cash', amountMinor: minor })
  const entries = (given: Given[]) => given.map(([id, totalMinor]) => ({ paymentId: id === 'cash' ? 'o:cash' : id, method: ['cash', 'C'].includes(id) ? 'cash' : 'external', totalMinor }))
  const even = [typed(1000), reader(1000)], three = [typed(500), reader(1000), drawer(500)]

  it.each<[string, TillTender[], Given[], number, number | undefined, Given[], ('cash' | 'original_method')?]>([
    ['S1: the typed card is used up', even, [['cash', 1000]], 1000, 0, [['R', 1000]]],
    ['S2: nothing refunded before', even, [], 1000, 1000, [['T', 1000]]],
    ['S3: more than the typed card took', even, [], 1500, 1000, [['T', 1000], ['R', 500]]],
    ['S4: a part is left', even, [['cash', 400]], 1000, 600, [['T', 600], ['R', 400]]],
    ['S5: the reader came first', [reader(1000), typed(1000)], [['cash', 1000]], 1000, 0, [['R', 1000]]],
    ['S6: typed card and cash are both used up', three, [['C', 1000]], 1000, 0, [['R', 1000]]],
    ['S7: typed card and reader cover it', three, [['C', 300]], 1500, 700, [['T', 500], ['R', 1000]]],
    ['S8: typed card and cash share what is left', three, [['C', 300]], 1700, 700, [['T', 500], ['R', 1000], ['C', 200]]],
    ['S9: two reader tenders', [reader(600, 'R1'), typed(800), reader(600, 'R2')], [['cash', 800]], 1200, 0, [['R1', 600], ['R2', 600]]],
    ['S10: not given', even, [['cash', 1000]], 1000, undefined, [['T', 1000]]],
    ['S11: to cash', even, [], 1000, 1000, [['cash', 1000]], 'cash'],
    ['S11b: to cash is never limited', even, [], 1000, 0, [['cash', 1000]], 'cash'],
    ['S12: one cent is left', even, [['cash', 999]], 1001, 1, [['T', 1], ['R', 1000]]],
    ['S13: to cash is one entry, also above what is left', three, [], 1700, 700, [['C', 1700]], 'cash'],
    ['S14: two typed cards share what is left', [typed(600, 'T1'), typed(600, 'T2'), reader(1000)], [['cash', 300]], 1200, 900, [['T1', 600], ['T2', 300], ['R', 300]]],
    ['S15: the first typed card takes the rest of what is left', [typed(600, 'T1'), typed(600, 'T2'), reader(1000)], [['cash', 700]], 1000, 500, [['T1', 500], ['R', 500]]],
  ])('%s', (_name, tenders, earlier, totalMinor, otherLeftMinor, expected, destination = 'original_method') => {
    expect(splitRefund({ orderId: 'o', tenders, earlier: entries(earlier), totalMinor, destination, otherLeftMinor }).refunds).toEqual(entries(expected))
  })

  it('never asks a payment for more than it has left (2,000 random sales)', () => {
    let seed = 2244
    const upTo = (max: number) => { seed = (seed * 48271) % 2147483647; return seed % (max + 1) }
    for (let round = 0; round < 2000; round++) {
      const tenders: TillTender[] = Array.from({ length: 1 + upTo(4) }, (_, index) => {
        const amountMinor = 1 + upTo(2000), kind = upTo(2)
        return { id: `p${index}`, method: kind === 2 ? 'cash' : 'external', amountMinor, ...(kind === 0 && { capMinor: amountMinor }) }
      })
      const readers = tenders.filter(tender => tender.capMinor !== undefined), others = tenders.filter(tender => tender.capMinor === undefined)
      const earlier: SplitEntry[] = []
      let otherLeftMinor = others.reduce((sum, tender) => sum + tender.amountMinor, 0)
      for (const tender of readers) {
        const totalMinor = upTo(tender.amountMinor)
        tender.capMinor! -= totalMinor
        earlier.push({ paymentId: tender.id as string, method: tender.method, totalMinor })
      }
      // Earlier refunds of the other payment, to a tender of its own or as plain cash.
      for (let count = upTo(3); count > 0 && otherLeftMinor > 0; count--) {
        const tender = others[upTo(others.length)], totalMinor = Math.min(upTo(otherLeftMinor), tender?.amountMinor ?? Infinity)
        otherLeftMinor -= totalMinor
        earlier.push({ paymentId: tender ? tender.id as string : 'o:cash', method: tender?.method ?? 'cash', totalMinor })
      }
      const totalMinor = upTo(readers.reduce((sum, tender) => sum + tender.capMinor!, 0) + otherLeftMinor)
      const { refunds } = splitRefund({ orderId: 'o', tenders, earlier, totalMinor, destination: 'original_method', otherLeftMinor })
      const sum = (list: SplitEntry[]) => list.reduce((total, entry) => total + entry.totalMinor, 0)
      const capOf = (entry: SplitEntry) => readers.find(tender => tender.id === entry.paymentId)?.capMinor
      expect(sum(refunds)).toBe(totalMinor)
      expect(sum(refunds.filter(entry => capOf(entry) === undefined))).toBeLessThanOrEqual(otherLeftMinor)
      for (const entry of refunds) expect(entry.totalMinor).toBeLessThanOrEqual(capOf(entry) ?? otherLeftMinor)
      expect(refunds.every(entry => entry.totalMinor > 0)).toBe(true)
    }
  })
})

describe('the split after a card refund failed and was undone (#2278)', () => {
  type Part = [id: string, minor: number, undone?: 'undone']
  const reader = (amountMinor: number, capMinor = amountMinor, id = 'R') => ({ id, method: 'external', amountMinor, capMinor })
  const typed = { id: 'T', method: 'external', amountMinor: 106 }, drawer = (amountMinor = 600) => ({ id: 'C', method: 'cash', amountMinor })
  const entries = (parts: Part[]) => parts.map(([id, totalMinor]) => ({ paymentId: id === 'cash' ? 'o:cash' : id, method: ['cash', 'C'].includes(id) ? 'cash' : 'external', totalMinor }))
  const payments = ['R', 'A', 'B'].map(id => ({ id: `medusa-${id}`, providerId: 'pp_tally-terminal', amountMinor: 0, capturedMinor: 0, refundedMinor: 0, terminalClientPaymentId: id }))
  const refund = (...parts: Part[]) => ({ refunds: entries(parts), medusa_refunds: parts.map(([id, totalMinor, undone]) => ({
    paymentId: ['R', 'A', 'B'].includes(id) ? `medusa-${id}` : 'medusa-own', totalMinor, startedAt: 'then', refundId: 'refund', ...(undone && { failedAt: 'later' }) })) })
  const half = [reader(600), drawer()], two = [reader(500, 500, 'A'), reader(500, 500, 'B')]

  // A reader's cap is what its Medusa payment holds: an undone refund is back in it, a good one and a planned one are not.
  it.each<[string, TillTender[], ReturnType<typeof refund>[], number, number, Part[]]>([
    ['1: the reader covers it', [reader(1525), typed], [refund(['R', 1333, 'undone'])], 1010, 106, [['R', 1010]]],
    ['2: the reader gives all it has, the drawer the rest', half, [refund(['R', 400, 'undone'])], 800, 600, [['R', 600], ['C', 200]]],
    ['3: the same with more from the drawer', half, [refund(['R', 400, 'undone'])], 1000, 600, [['R', 600], ['C', 400]]],
    ['4: a refund that stands is still counted', [reader(600, 200), drawer()], [refund(['R', 400])], 800, 600, [['R', 200], ['C', 600]]],
    ['5: one undone, then one that stands', [reader(600, 200), drawer()], [refund(['R', 400, 'undone']), refund(['R', 400])], 400, 600, [['R', 200], ['C', 200]]],
    ['6: only the card part of a refund was undone', half, [refund(['R', 600, 'undone'], ['C', 200])], 1000, 400, [['R', 600], ['C', 400]]],
    ['6b: the typed card part of that refund still counts', [reader(600), { ...typed, amountMinor: 300 }, drawer(300)], [refund(['R', 600, 'undone'], ['T', 200])], 1000, 400, [['R', 600], ['T', 100], ['C', 300]]],
    ['7: two readers', two, [refund(['A', 500, 'undone'])], 700, 0, [['A', 500], ['B', 200]]],
    ['7b: two readers in one refund, one part undone', [two[0], reader(500, 200, 'B')], [refund(['A', 500, 'undone'], ['B', 300])], 700, 0, [['A', 500], ['B', 200]]],
    ['8: another refund is planned on the reader', [reader(600, 300), drawer()], [refund(['R', 400, 'undone']), refund(['R', 300])], 500, 600, [['R', 300], ['C', 200]]],
    ['9: a part was refunded in Medusa Admin', [reader(600, 300), drawer()], [refund(['R', 400, 'undone'])], 600, 600, [['R', 300], ['C', 300]]],
    ['12: everything that is left, before its rounding', [reader(600), drawer(601)], [refund(['R', 400, 'undone'])], 1201, 601, [['R', 600], ['C', 601]]],
  ])('%s', (_name, tenders, earlier, totalMinor, otherLeftMinor, expected) => {
    expect(splitRefund({ orderId: 'o', tenders, earlier: givenBack(earlier, payments), totalMinor, destination: 'original_method', otherLeftMinor }).refunds).toEqual(entries(expected))
  })

  it('only the undone card part itself stops counting', () => {
    const rows = [refund(['A', 500, 'undone'], ['B', 300], ['T', 50], ['C', 20]), refund(['A', 100])]
    expect(givenBack(rows, payments)).toEqual(entries([['B', 300], ['T', 50], ['C', 20], ['A', 100]]))
  })
})
