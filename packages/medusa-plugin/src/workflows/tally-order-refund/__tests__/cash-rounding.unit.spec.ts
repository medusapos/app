import { placeRounding, refundRoundingRefusal, ROUNDING_UNPAYABLE_MESSAGE, storedCashRoundings, takeRoundingFromReaders } from '../cash-rounding'
import { terminalEntriesUnchanged } from '../money-plan'
import type { SplitEntry } from '../split'

describe('storedCashRoundings', () => {
  const valid = { paymentId: 'cash1', minor: 2, ignored: true }
  it('copies only the payment id and signed minor from each entry', () => {
    const second = { paymentId: 'cash2', minor: -1 }
    const entries = storedCashRoundings({ tally_cash_roundings: [valid, second] })
    expect(entries).toEqual([{ paymentId: 'cash1', minor: 2 }, second])
    expect(entries[1]).not.toBe(second)
  })

  it.each([undefined, null, {}, ...[undefined, null, 'bad', [valid, null], [valid, 2], [valid, []],
    [valid, { ...valid, paymentId: '' }], [valid, { ...valid, paymentId: 1 }], [valid, { ...valid, minor: 2 ** 53 }],
    [valid, { ...valid, minor: -1.5 }], [valid, Object.assign(new Date(), valid)],
  ].map(value => ({ tally_cash_roundings: value }))])('ignores all of malformed metadata %p', metadata => {
    expect(storedCashRoundings(metadata)).toEqual([])
  })
})

describe('refundRoundingRefusal', () => {
  it.each([
    [0, 2, true, 0], [0, 2, false, 0], [2, 2, true, 0], [-2, -2, true, 0], [0, 2, false, 2],
  ] as const)('accepts requested %i, stored %i, emptying %p, earlier %i', (requestedMinor, storedMinor, emptiesLines, earlierRoundingMinor) => {
    expect(refundRoundingRefusal({ requestedMinor, storedMinor, emptiesLines, earlierRoundingMinor })).toBeNull()
  })

  it.each([
    [2, 0, true, 0, 0, 'This sale took no cash rounding to hand back.'],
    [3, 2, true, 0, 2, "The cash rounding differs from the sale's."],
    [-2, 2, false, 2, 2, "The cash rounding differs from the sale's."],
    [2, 2, false, 0, 0, "The cash rounding goes back only on the refund that takes every line's remaining quantity."],
  ] as const)('refuses requested %i, stored %i, emptying %p, earlier %i', (requestedMinor, storedMinor, emptiesLines, earlierRoundingMinor, expectedRoundingMinor, message) => {
    expect(refundRoundingRefusal({ requestedMinor, storedMinor, emptiesLines, earlierRoundingMinor })).toEqual({
      code: 'amount_mismatch', message, data: { expectedRoundingMinor, requestedRoundingMinor: requestedMinor },
    })
  })

  it.each([true, false])('refuses a second handback before checking emptying (%p)', emptiesLines => {
    expect(refundRoundingRefusal({ requestedMinor: 2, storedMinor: 2, emptiesLines, earlierRoundingMinor: 2 })).toEqual({
      code: 'order_state', message: "This sale's cash rounding was already handed back.", data: { reason: 'cash_rounding_refunded' },
    })
  })
})

describe('placeRounding', () => {
  const cash = (totalMinor: number, paymentId = 'cash1') => ({ paymentId, method: 'cash', totalMinor })
  const card = { paymentId: 'card1', method: 'card', totalMinor: 500 }
  const place = (refunds: SplitEntry[], minor: number) => placeRounding({ orderId: 'o', refunds,
    roundings: [{ paymentId: 'cash1', minor }], roundingMinor: minor })

  it.each([
    { refunds: [cash(248)], minor: 2, expected: [cash(250)], byMethod: { cash: 250 } },
    { refunds: [card, cash(548)], minor: 2, expected: [card, cash(550)], byMethod: { card: 500, cash: 550 } },
    { refunds: [cash(252)], minor: -2, expected: [cash(250)], byMethod: { cash: 250 } },
    { refunds: [card, cash(300, 'o:cash')], minor: 2, expected: [card, cash(302, 'o:cash')], byMethod: { card: 500, cash: 302 } },
    { refunds: [card], minor: 2, expected: [card, cash(2, 'o:cash')], byMethod: { card: 500, cash: 2 } },
    { refunds: [cash(2), card], minor: -2, expected: [card], byMethod: { card: 500 } },
    { refunds: [card], minor: -2, expected: [{ ...card, totalMinor: 498 }], byMethod: { card: 498 } },
    { refunds: [card, cash(1, 'o:cash')], minor: -2, expected: [{ ...card, totalMinor: 498 }, cash(1, 'o:cash')], byMethod: { card: 498, cash: 1 } },
    { refunds: [card, cash(4, 'other'), cash(1)], minor: -2, expected: [card, cash(2, 'other'), cash(1)], byMethod: { card: 500, cash: 3 } },
    { refunds: [{ ...card, totalMinor: 5 }, cash(4, 'o:cash')], minor: -8, expected: [{ ...card, totalMinor: 1 }], byMethod: { card: 1 } },
    { refunds: [{ ...card, totalMinor: 3 }, { paymentId: 'gift1', method: 'gift', totalMinor: 3 }, cash(3, 'o:cash')], minor: -7,
      expected: [{ ...card, totalMinor: 2 }], byMethod: { card: 2 } },
    { refunds: [{ ...card, totalMinor: 5 }, cash(4, 'o:cash')], minor: -9, expected: [], byMethod: {} },
  ])('places $minor on $refunds without changing the input', ({ refunds, minor, expected, byMethod }) => {
    const before = refunds.map(entry => ({ ...entry }))
    expect(place(refunds, minor)).toEqual({ ok: true, refunds: expected, byMethod })
    expect(refunds).toEqual(before)
  })

  it.each([{ refunds: [], minor: -2 }, { refunds: [cash(2)], minor: -3 }])('refuses unpayable $minor on $refunds', ({ refunds, minor }) => {
    expect(place(refunds, minor)).toEqual({ ok: false, error: { code: 'order_state',
      message: ROUNDING_UNPAYABLE_MESSAGE, data: { reason: 'cash_rounding_unpayable' } } })
  })

  it('refuses when the whole split is one minor unit short', () => {
    expect(place([{ ...card, totalMinor: 5 }, cash(4, 'o:cash')], -10)).toEqual({ ok: false, error: { code: 'order_state',
      message: ROUNDING_UNPAYABLE_MESSAGE, data: { reason: 'cash_rounding_unpayable' } } })
  })

  it('keeps the original placement when a later rounding covers the earlier shortfall', () => {
    const roundings = [{ paymentId: 'cash1', minor: -2 }, { paymentId: 'missing', minor: 1 }]
    const card250 = { ...card, totalMinor: 250 }
    expect(placeRounding({ orderId: 'o', refunds: [card250, cash(1)], roundings, roundingMinor: -1 }))
      .toEqual({ ok: true, refunds: [card250], byMethod: { card: 250 } })
  })

  it('in the fallback, a rounding its own leg can take still goes on that leg', () => {
    const roundings = [{ paymentId: 'cash1', minor: -2 }, { paymentId: 'cash2', minor: -2 }]
    expect(placeRounding({ orderId: 'o', refunds: [cash(2), card, cash(1, 'cash2')], roundings, roundingMinor: -4 }))
      .toEqual({ ok: true, refunds: [{ ...card, totalMinor: 498 }, cash(1, 'cash2')], byMethod: { card: 498, cash: 1 } })
  })

  it('places each stored rounding on its own tender', () => {
    const roundings = [{ paymentId: 'cash1', minor: 2 }, { paymentId: 'cash2', minor: -1 }]
    expect(placeRounding({ orderId: 'o', refunds: [cash(248), cash(101, 'cash2')], roundings, roundingMinor: 1 }))
      .toEqual({ ok: true, refunds: [cash(250), cash(100, 'cash2')], byMethod: { cash: 350 } })
  })

  it('uses the last cash entry, including one just appended', () => {
    const roundings = [{ paymentId: 'missing', minor: 3 }, { paymentId: 'also-missing', minor: -1 }]
    expect(placeRounding({ orderId: 'o', refunds: [card], roundings, roundingMinor: 2 }))
      .toEqual({ ok: true, refunds: [card, cash(2, 'o:cash')], byMethod: { card: 500, cash: 2 } })
    expect(placeRounding({ orderId: 'o', refunds: [cash(10), cash(20, 'cash2'), card], roundings, roundingMinor: 2 }))
      .toEqual({ ok: true, refunds: [cash(10), cash(22, 'cash2'), card], byMethod: { cash: 32, card: 500 } })
  })

  const negative = { paymentId: 'c1', minor: -10 }
  const positive = { paymentId: 'c2', minor: 3 }
  it.each([
    { roundings: [negative, positive], cashMinor: 4, expected: 2 },
    { roundings: [positive, negative], cashMinor: 4, expected: 2 },
    { roundings: [negative, positive], cashMinor: 3, expected: 1 },
  ])('places mixed-sign roundings whenever the net fits, whatever their stored order (#772)', ({ roundings, cashMinor, expected }) => {
    const refunds = [{ ...card, totalMinor: 5 }, cash(cashMinor, 'o:cash')]
    const before = refunds.map(entry => ({ ...entry }))
    expect(placeRounding({ orderId: 'o', refunds, roundings, roundingMinor: -7 }))
      .toEqual({ ok: true, refunds: [{ ...card, totalMinor: expected }], byMethod: { card: expected } })
    expect(refunds).toEqual(before)
  })

  it('refuses mixed-sign roundings when the whole split is smaller than the net (#772)', () => {
    const refunds = [{ ...card, totalMinor: 3 }, cash(3, 'o:cash')]
    expect(placeRounding({ orderId: 'o', refunds, roundings: [negative, positive], roundingMinor: -7 }))
      .toEqual({ ok: false, error: { code: 'order_state', message: ROUNDING_UNPAYABLE_MESSAGE,
        data: { reason: 'cash_rounding_unpayable' } } })
  })

  it('the spread takes nothing from an entry at or below zero (#773)', () => {
    const refunds = [{ ...card, totalMinor: 3 }, { paymentId: 'gift1', method: 'gift', totalMinor: 3 }, cash(-1, 'x')]
    expect(placeRounding({ orderId: 'o', refunds, roundings: [{ paymentId: 'missing', minor: -4 }], roundingMinor: -4 }))
      .toEqual({ ok: false, error: { code: 'order_state', message: ROUNDING_UNPAYABLE_MESSAGE,
        data: { reason: 'cash_rounding_unpayable' } } })
  })

  it("keeps the stored-order fallback's placement when it is accepted (#772)", () => {
    const card10 = { ...card, totalMinor: 10 }
    const gift = { paymentId: 'gift1', method: 'gift', totalMinor: 10 }
    const roundings = [{ paymentId: 'missing', minor: -2 }, { paymentId: 'missing', minor: 5 }]
    expect(placeRounding({ orderId: 'o', refunds: [card10, gift], roundings, roundingMinor: 3 }))
      .toEqual({ ok: true, refunds: [card10, { ...gift, totalMinor: 8 }, cash(5, 'o:cash')], byMethod: { card: 10, gift: 8, cash: 5 } })
  })

  const reader = (totalMinor: number, paymentId = 'reader1') => ({ paymentId, method: 'external', totalMinor })
  const typed = (totalMinor: number) => ({ paymentId: 'typed1', method: 'card', totalMinor })
  const onReader = { paymentId: 'reader1', minor: -4 }, onCash = { paymentId: 'cash1', minor: -4 }
  const placeWithReaders = (refunds: SplitEntry[], roundings: { paymentId: string; minor: number }[]) => placeRounding({ orderId: 'o', refunds, roundings,
    roundingMinor: roundings.reduce((sum, entry) => sum + entry.minor, 0), terminalTenderIds: ['reader1', 'reader2'] })

  it.each([
    { name: 'M5: two readers', refunds: [reader(1000), reader(1000, 'reader2'), cash(4, 'o:cash')], roundings: [{ paymentId: 'reader2', minor: -4 }],
      expected: [reader(1000), reader(1000, 'reader2')], byMethod: { external: 2000 } },
    { name: 'M6: the rounding of a cash tender', refunds: [reader(1000), cash(1004)], roundings: [onCash], expected: [reader(1000), cash(1000)], byMethod: { external: 1000, cash: 1000 } },
    { name: 'M6: the same with the rest on its own entry', refunds: [reader(1000), cash(1000), cash(4, 'o:cash')], roundings: [onCash],
      expected: [reader(1000), cash(996), cash(4, 'o:cash')], byMethod: { external: 1000, cash: 1000 } },
    { name: 'M7: the rounding of a reader tender', refunds: [reader(1000), cash(1004)], roundings: [onReader], expected: [reader(1000), cash(1000)], byMethod: { external: 1000, cash: 1000 } },
    { name: 'M10: a hand-typed card entry and no cash', refunds: [reader(998), typed(10)], roundings: [onReader], expected: [reader(998), typed(6)], byMethod: { external: 998, card: 6 } },
    { name: 'a cash entry goes before a hand-typed card entry', refunds: [reader(998), cash(10), typed(10)], roundings: [onReader],
      expected: [reader(998), cash(6), typed(10)], byMethod: { external: 998, cash: 6, card: 10 } },
    { name: 'M11: a positive rounding of a cash tender', refunds: [reader(1000), cash(998)], roundings: [{ paymentId: 'cash1', minor: 2 }],
      expected: [reader(1000), cash(1000)], byMethod: { external: 1000, cash: 1000 } },
    { name: 'a positive rounding of a reader tender stays on it', refunds: [reader(998), cash(4)], roundings: [{ paymentId: 'reader1', minor: 2 }],
      expected: [reader(1000), cash(4)], byMethod: { external: 1000, cash: 4 } },
    { name: 'M12: two roundings of opposite sign', refunds: [reader(998), cash(4, 'o:cash')], roundings: [onReader, { paymentId: 'cash1', minor: 2 }],
      expected: [reader(998), cash(2, 'o:cash')], byMethod: { external: 998, cash: 2 } },
  ])('takes no negative rounding off a reader entry - $name', ({ refunds, roundings, expected, byMethod }) => {
    expect(placeWithReaders(refunds, roundings)).toEqual({ ok: true, refunds: expected, byMethod })
  })

  it.each([
    { name: 'M8: only the reader entry', refunds: [reader(998)] },
    { name: 'M9: too little beside the reader entry', refunds: [reader(998), cash(2, 'o:cash')] },
  ])('refuses a negative rounding that only a reader entry could carry - $name', ({ refunds }) => {
    expect(placeWithReaders(refunds, [onReader])).toEqual({ ok: false, error: { code: 'order_state',
      message: ROUNDING_UNPAYABLE_MESSAGE, data: { reason: 'cash_rounding_unpayable' } } })
  })

  it('places zero by copying every entry unchanged and summing the methods', () => {
    const refunds = [cash(248), cash(3, 'cash2'), { ...card, totalMinor: 0 }]
    const result = placeRounding({ orderId: 'o', refunds, roundings: [{ paymentId: 'cash1', minor: 2 }], roundingMinor: 0 })
    expect(result).toEqual({ ok: true, refunds, byMethod: { cash: 251, card: 0 } })
    if (result.ok) {
      expect(result.refunds).not.toBe(refunds)
      result.refunds.forEach((entry, index) => expect(entry).not.toBe(refunds[index]))
    }
  })
})

describe('takeRoundingFromReaders', () => {
  const readers = ['reader1', 'reader2']
  const reader = (totalMinor: number, paymentId = 'reader1') => ({ paymentId, method: 'external', totalMinor })
  const rest = (totalMinor: number) => ({ paymentId: 'o:cash', method: 'cash', totalMinor })
  const take = (refunds: SplitEntry[], roundingMinor = -4, systemLeftMinor = 4) =>
    takeRoundingFromReaders({ orderId: 'o', refunds, roundingMinor, terminalTenderIds: readers, systemLeftMinor })

  it('says what the cashier can do when the rounding cannot be settled', () => {
    expect(ROUNDING_UNPAYABLE_MESSAGE).toBe("The till can't settle this sale's cash rounding with this refund. Refund it in Medusa Admin.")
  })

  it.each([
    { name: 'A1: shipping kept', refunds: [reader(2000)], taken: [reader(1996), rest(4)], placed: [reader(1996)], external: 1996 },
    { name: 'A2: an amount deducted', refunds: [reader(1904)], taken: [reader(1900), rest(4)], placed: [reader(1900)], external: 1900 },
    { name: 'A4: half of the rest is reached', refunds: [reader(998), rest(2)], taken: [reader(996), rest(4)], placed: [reader(996)], external: 996 },
    { name: 'A8: two readers', refunds: [reader(1500), reader(404, 'reader2')], taken: [reader(1500), reader(400, 'reader2'), rest(4)],
      placed: [reader(1500), reader(400, 'reader2')], external: 1900 },
    { name: 'A9: the last reader entry holds less', refunds: [reader(1500), reader(3, 'reader2')], taken: [reader(1499), rest(4)], placed: [reader(1499)], external: 1499 },
  ])('takes what is missing off the readers - $name', ({ refunds, taken, placed, external }) => {
    const before = refunds.map(entry => ({ ...entry })), sum = (entries: SplitEntry[]) => entries.reduce((total, entry) => total + entry.totalMinor, 0)
    const result = take(refunds)!
    expect(result).toEqual(taken)
    expect(sum(result)).toBe(sum(before))
    expect(refunds).toEqual(before)
    const placement = placeRounding({ orderId: 'o', refunds: result, roundings: [{ paymentId: 'reader1', minor: -4 }], roundingMinor: -4, terminalTenderIds: readers })
    expect(placement).toEqual({ ok: true, refunds: placed, byMethod: { external } })
    expect(placement.ok && terminalEntriesUnchanged(result, placement.refunds, readers)).toBe(true)
  })

  it.each([
    { name: 'A5: cash took part of the rest', refunds: [reader(1000), rest(2)], minor: -4, left: 2 },
    { name: 'A6: cash took all of the rest', refunds: [reader(2000)], minor: -4, left: 0 },
    { name: 'A7: the rest carries it', refunds: [reader(2000), rest(4)], minor: -4, left: 4 },
    { name: 'A10: a hand-typed card carries it', refunds: [reader(1000), { paymentId: 'typed1', method: 'card', totalMinor: 4 }], minor: -4, left: 4 },
    { name: 'A11: a positive rounding', refunds: [reader(2000)], minor: 4, left: 4 },
    { name: 'A12: no rounding', refunds: [reader(2000)], minor: 0, left: 4 },
    { name: 'A13: a pending refund holds 1 of the rest', refunds: [reader(2000)], minor: -4, left: 3 },
    { name: 'A14: no system payment', refunds: [reader(2000)], minor: -4, left: 0 },
    { name: 'the readers hold less than is missing', refunds: [reader(1), reader(2, 'reader2')], minor: -4, left: 4 },
  ])('does not apply - $name', ({ refunds, minor, left }) => {
    expect(take(refunds, minor, left)).toBeNull()
  })
})
