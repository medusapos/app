import { createHash } from 'node:crypto'
import { priceRefund, type PricedLine, type PriceRefundInput, type RefundableLine } from '../price'

// The order of every row: 2 × A at 10.00 and 1 × B at 5.00, 19 %.
type Tax = 'incl' | 'excl'
const GOODS: Record<Tax, { A: [number, number]; B: [number, number]; total: number }> = {
  incl: { A: [1681, 319], B: [420, 80], total: 2500 },
  excl: { A: [2000, 380], B: [500, 95], total: 2975 },
}
const line = (id: string, quantity: number, [netMinor, taxMinor]: [number, number], returnedQuantity = 0): RefundableLine =>
  ({ id, quantity, netMinor, taxMinor, returnedQuantity })
const ask = (units: Record<string, number>) => Object.entries(units).map(([orderLineId, quantity]) => ({ orderLineId, quantity, restock: true }))
const allBack = ask({ A: 2, B: 1 })

interface Case { tax?: Tax; credit?: number; card?: number; shipping?: number; cardLeft?: number; returned?: Record<string, number>; requested?: Record<string, number>
  givenBack?: number; deductedBefore?: number; earlier?: PriceRefundInput['earlier']; lines?: RefundableLine[]; decimals?: number; paidLater?: boolean; requestedInAdmin?: boolean }

/** The card pays what the store credit does not, unless the case says otherwise. */
function order({ tax = 'incl', credit = 1000, shipping = 0, returned = {}, requested = {}, earlier = [], decimals = 2, ...rest }: Case): Omit<PriceRefundInput, 'request'> {
  const goods = GOODS[tax]
  const card = rest.card ?? goods.total + shipping - credit
  return { decimals, earlier, shippingMinor: shipping, linesMoneyMinor: card - shipping, paidMinor: card, outsideRefundsMinor: 0, unrecorded: [], paidLater: rest.paidLater,
    lines: rest.lines ?? [line('A', 2, goods.A, returned.A), line('B', 1, goods.B, returned.B)], refundableMoneyMinor: rest.cardLeft ?? card,
    storeCredit: { soldMinor: credit, givenBackMinor: rest.givenBack ?? 0, deductedMinor: rest.deductedBefore ?? 0, requested, requestedInAdmin: rest.requestedInAdmin ?? false } }
}
type Request = Partial<PriceRefundInput['request']>
const price = (input: Case, request: Request) => priceRefund({ ...order(input), request: { lines: allBack, shippingMinor: 0, adjustmentMinor: 0, totalMinor: 0, ...request } })
const gross = (lines: PricedLine[]) => lines.reduce((sum, entry) => sum + entry.netMinor + entry.taxMinor, 0)
const earlierRow = (units: Record<string, [number, number, number]>, totalMinor: number) => ({ shippingMinor: 0, medusaRefundId: 'refund_1', totalMinor,
  lines: Object.entries(units).map(([orderLineId, [quantity, netMinor, taxMinor]]) => ({ orderLineId, quantity, restock: true, netMinor, taxMinor })) })

describe('a refund of an order part-paid with store credit, once everything left comes back', () => {
  const rows: [string, Case, Request, { total: number; lines?: number; credit: number; payment?: number }][] = [
    ['row 1 incl: card 15.00 and credit 10.00, all back', {}, {}, { total: 1500, credit: 1000 }],
    ['row 2 excl: card 19.75 and credit 10.00, all back', { tax: 'excl' }, {}, { total: 1975, credit: 1000 }],
    ['row 3 incl: credit 27.00 covers part of the shipping', { shipping: 500, credit: 2700 }, {}, { total: 300, credit: 2200 }],
    ['row 4 excl: credit 31.75 covers part of the shipping', { tax: 'excl', shipping: 595, credit: 3175 }, {}, { total: 395, credit: 2580 }],
    ['row 5 incl: B received in Admin, no money given', { returned: { B: 1 } }, { lines: ask({ A: 2 }) }, { total: 1500, credit: 1000 }],
    ['row 5 excl: B received in Admin, no money given', { tax: 'excl', returned: { B: 1 } }, { lines: ask({ A: 2 }) }, { total: 1975, credit: 1000 }],
    ['row 6 incl: B received and 5.00 refunded in Admin', { returned: { B: 1 }, cardLeft: 1000 }, { lines: ask({ A: 2 }) }, { total: 1000, credit: 1000 }],
    ['row 6 excl: B received and 5.95 refunded in Admin', { tax: 'excl', returned: { B: 1 }, cardLeft: 1380 }, { lines: ask({ A: 2 }) }, { total: 1380, credit: 1000 }],
    ['row 7 excl: the last A, B unpaid, one A refunded before', { tax: 'excl', returned: { A: 1, B: 1 }, cardLeft: 785, earlier: [earlierRow({ A: [1, 1000, 190] }, 1190)] },
      { lines: ask({ A: 1 }) }, { total: 785, credit: 1000 }],
    ['row 7 excl: the last A, B refunded in Admin, one A refunded before', { tax: 'excl', returned: { A: 1, B: 1 }, cardLeft: 190, earlier: [earlierRow({ A: [1, 1000, 190] }, 1190)] },
      { lines: ask({ A: 1 }) }, { total: 190, credit: 1000 }],
    ['row 9 incl: credit 2.00, B received unpaid', { credit: 200, returned: { B: 1 } }, { lines: ask({ A: 2 }) }, { total: 2000, credit: 200, payment: 300 }],
    ['row 9 excl: credit 2.00, B received unpaid', { tax: 'excl', credit: 200, returned: { B: 1 } }, { lines: ask({ A: 2 }) }, { total: 2380, credit: 200, payment: 395 }],
    ['row 10 incl: extra 2.00', {}, { adjustmentMinor: 200 }, { total: 1500, lines: 1300, credit: 1000 }],
    ['row 10 excl: extra 2.00', { tax: 'excl' }, { adjustmentMinor: 200 }, { total: 1975, lines: 1775, credit: 1000 }],
    ['row 11 incl: shipping 5.00 refunded too', { shipping: 500 }, { shippingMinor: 500 }, { total: 2000, lines: 1500, credit: 1000 }],
    ['row 11 excl: shipping 5.95 refunded too', { tax: 'excl', shipping: 595 }, { shippingMinor: 595 }, { total: 2570, lines: 1975, credit: 1000 }],
    ['row 12 incl: deduction 3.00', {}, { adjustmentMinor: -300 }, { total: 1500, lines: 1800, credit: 700 }],
    ['row 12 excl: deduction 3.00', { tax: 'excl' }, { adjustmentMinor: -300 }, { total: 1975, lines: 2275, credit: 700 }],
    ['row 14 incl: goodwill 4.00 before', { cardLeft: 1100, earlier: [earlierRow({}, 400)] }, {}, { total: 1100, credit: 1000 }],
    ['row 14 excl: goodwill 4.00 before', { tax: 'excl', cardLeft: 1575, earlier: [earlierRow({}, 400)] }, {}, { total: 1575, credit: 1000 }],
    ['row 15 incl: goodwill 10.00 before', { cardLeft: 500, earlier: [earlierRow({}, 1000)] }, {}, { total: 500, credit: 1000 }],
    ['row 15 excl: goodwill 10.00 before', { tax: 'excl', cardLeft: 975, earlier: [earlierRow({}, 1000)] }, {}, { total: 975, credit: 1000 }],
    ['row 16 incl: B edited away, unpaid', { lines: [line('A', 2, GOODS.incl.A), line('B', 0, [0, 0])] }, { lines: ask({ A: 2 }) }, { total: 1500, credit: 1000 }],
    ['row 17 incl: A repriced from 10.00 to 8.00, unpaid', { lines: [line('A', 2, [1345, 255]), line('B', 1, GOODS.incl.B)] }, {}, { total: 1500, credit: 1000 }],
    ['row 19 incl: the card money was already all given back', { cardLeft: 0, returned: { A: 1 }, earlier: [earlierRow({ A: [1, 840, 160] }, 1500)] }, { lines: ask({ A: 1, B: 1 }) }, { total: 0, credit: 1000 }],
    ['row 20 incl: 5.00 credit given back in Admin for B', { returned: { B: 1 }, givenBack: 500 }, { lines: ask({ A: 2 }) }, { total: 1500, credit: 500 }],
    ['row 20 excl: 5.00 credit given back in Admin for B', { tax: 'excl', returned: { B: 1 }, givenBack: 500 }, { lines: ask({ A: 2 }) }, { total: 1975, credit: 500 }],
    ['row 22 incl: a return of B was cancelled before', { returned: { B: 0 }, requested: { B: 0 } }, {}, { total: 1500, credit: 1000 }],
    ['row 25 incl: no lines, everything back in Admin, the card money left as an extra', { returned: { A: 2, B: 1 } }, { lines: [], adjustmentMinor: 1500 }, { total: 1500, lines: 0, credit: 1000 }],
    ['a deduction of an earlier refund stays with the customer', { deductedBefore: 300 }, {}, { total: 1500, credit: 700 }],
  ]

  it.each(rows)('%s', (_name, input, request, { total, lines = total, credit, payment = 0 }) => {
    const open = { openStoreCreditMinor: credit, openPaymentMinor: payment }
    const result = price(input, { ...request, totalMinor: total, ...open })
    expect(result).toMatchObject({ ok: true, totalMinor: total, open })
    if (!result.ok) return
    expect(gross(result.lines)).toBe(lines)
    expect(result.lines.every(entry => entry.netMinor >= 0 && entry.taxMinor >= 0)).toBe(true)
    // One unit more than the store's figure is refused with that figure.
    expect(price(input, { ...request, totalMinor: total + 1, ...open })).toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { expectedMinor: total + 1, serverMinor: total, ...open } } })
    // A till that does not send the two figures gets them in the refusal.
    expect(price(input, { ...request, totalMinor: total })).toMatchObject({ ok: false, error: { code: 'order_state', data: { state: 'store_credit_open', ...open } } })
  })

  it.each<[string, Case, number, [number, number][]]>([
    ['row 1 incl', {}, 1500, [[1009, 191], [252, 48]]],
    ['row 2 excl', { tax: 'excl' }, 1975, [[1328, 252], [332, 63]]],
    ['row 26 without decimals', { decimals: 0, credit: 10, card: 15, lines: [line('A', 2, [17, 3]), line('B', 1, [4, 1])] }, 15, [[10, 2], [2, 1]]],
    ['row 26 with three decimals', { decimals: 3, credit: 10000, card: 15000, lines: [line('A', 2, [16807, 3193]), line('B', 1, [4202, 798])] }, 15000, [[10084, 1916], [2521, 479]]],
  ])('%s: splits the reduction by gross, then net and tax', (_name, input, totalMinor, split) => {
    const result = price(input, { totalMinor, openStoreCreditMinor: input.credit ?? 1000, openPaymentMinor: 0 })
    expect(result).toMatchObject({ ok: true, totalMinor, lines: split.map(([netMinor, taxMinor]) => ({ netMinor, taxMinor })) })
  })

  it('row 26: the refusal names the open amount in the currency’s own digits', () => {
    const yen = price({ decimals: 0, credit: 10, card: 15, lines: [line('A', 2, [17, 3]), line('B', 1, [4, 1])] }, { totalMinor: 15 })
    expect(yen).toMatchObject({ error: { message: expect.stringContaining('This leaves 10 open as store credit.') } })
    const dinar = price({ decimals: 3, credit: 10000, card: 15000, lines: [line('A', 2, [16807, 3193]), line('B', 1, [4202, 798])] }, { totalMinor: 15000 })
    expect(dinar).toMatchObject({ error: { message: expect.stringContaining('This leaves 10.000 open as store credit.') } })
  })
})

describe('what an order part-paid with store credit refuses', () => {
  const open = { openStoreCreditMinor: 1000, openPaymentMinor: 0 }
  const refusal = (input: Case, request: Request) => {
    const result = price(input, { ...open, ...request })
    return result.ok ? result : result.error
  }

  it('row 8: only some items come back', () => {
    for (const lines of [ask({ A: 1 }), ask({ A: 2 }), ask({ B: 1 }), ask({ A: 1, B: 1 })]) {
      expect(refusal({}, { lines, totalMinor: 500 })).toEqual({ code: 'order_state', data: { state: 'store_credit' }, message:
        'This order was partly paid with store credit. The till can refund it once everything left on it comes back. Refund part of it in Medusa Admin.' })
    }
  })

  it('row 13: shipping that the card money left does not cover', () => {
    expect(refusal({ shipping: 500, credit: 2700 }, { shippingMinor: 500, totalMinor: 300 })).toMatchObject({ code: 'order_state', data: { reason: 'not_enough_money_left' },
      message: expect.stringContaining('Leave the shipping or the extra amount out') })
  })

  it('a deduction above the price of the goods', () => {
    expect(refusal({}, { adjustmentMinor: -2600, totalMinor: 0 })).toMatchObject({ code: 'order_state', data: { reason: 'deduction_too_large' } })
  })

  it('row 18: another payment still holds money', () => {
    expect(refusal({ card: 800, paidLater: true }, { totalMinor: 800 })).toMatchObject({ code: 'order_state', data: { reason: 'other_payment' },
      message: expect.stringContaining('Refund that payment in Medusa Admin') })
  })

  it('row 21: units only requested for return in Admin', () => {
    expect(refusal({ returned: { B: 1 }, requested: { B: 1 }, requestedInAdmin: true }, { lines: ask({ A: 2 }), totalMinor: 1500 })).toMatchObject({ code: 'order_state',
      data: { reason: 'return_requested' }, message: expect.stringContaining('Receive or cancel that return there') })
  })

  it("the till's own return that is not received yet counts through its refund only", () => {
    const waiting = { returned: { B: 1 }, requested: { B: 1 } }
    expect(refusal(waiting, { lines: ask({ A: 2 }), totalMinor: 1500 })).toMatchObject({ data: { state: 'store_credit' } })
    expect(refusal({ ...waiting, cardLeft: 1000, earlier: [earlierRow({ B: [1, 420, 80] }, 500)] }, { lines: ask({ A: 2 }), totalMinor: 1000 })).toMatchObject({ ok: true, totalMinor: 1000 })
  })

  it('a unit refunded at the till and received counts once', () => {
    const oneBack = { returned: { A: 1 }, cardLeft: 300, earlier: [earlierRow({ A: [1, 840, 160] }, 1200)] }
    expect(refusal(oneBack, { lines: ask({ B: 1 }), totalMinor: 300 })).toMatchObject({ data: { state: 'store_credit' } })
    expect(refusal(oneBack, { lines: ask({ A: 1, B: 1 }), totalMinor: 300 })).toMatchObject({ ok: true, totalMinor: 300 })
  })

  it('row 23: an item added later in Admin is not in the request', () => {
    const lines = [line('A', 2, GOODS.incl.A), line('B', 1, GOODS.incl.B), line('C', 1, [84, 16])]
    expect(refusal({ lines }, { totalMinor: 1500 })).toMatchObject({ data: { state: 'store_credit' } })
  })

  it('row 25: a request without lines before everything is back', () => {
    expect(refusal({ returned: { A: 2 } }, { lines: [], adjustmentMinor: 1500, totalMinor: 1500 })).toMatchObject({ data: { state: 'store_credit' } })
    expect(refusal({ returned: { A: 2 } }, { lines: [], shippingMinor: 100, totalMinor: 100 })).toMatchObject({ data: { state: 'store_credit' } })
  })

  it('row 28: no card payment at all', () => {
    const input = { ...order({ credit: 2500 }), refundableMoneyMinor: null, linesMoneyMinor: null, paidMinor: null }
    expect(priceRefund({ ...input, request: { lines: allBack, shippingMinor: 0, adjustmentMinor: 0, totalMinor: 0 } })).toMatchObject({ error: { code: 'nothing_to_refund' } })
  })

  it('more units than are left, and a refund made outside the till, before the rules of store credit', () => {
    expect(refusal({ returned: { B: 1 } }, { totalMinor: 1500 })).toMatchObject({ code: 'quantity_exceeds' })
    expect(priceRefund({ ...order({}), outsideRefundsMinor: 100, request: { lines: allBack, shippingMinor: 0, adjustmentMinor: 0, totalMinor: 1500, ...open } }))
      .toMatchObject({ error: { data: { reason: 'refunded_outside_till' } } })
  })

  it('more shipping than the order has left, with the figure the store would refund', () => {
    expect(refusal({ shipping: 500 }, { shippingMinor: 600, totalMinor: 2000 })).toMatchObject({ code: 'amount_mismatch', data: { serverMinor: 2000, ...open } })
  })

  it('F1 to F3: a figure missing, wrong and right', () => {
    const right = { lines: allBack, totalMinor: 1500 }
    for (const given of [{}, { openStoreCreditMinor: 1000 }, { openPaymentMinor: 0 }]) {
      expect(price({}, { ...right, ...given })).toEqual({ ok: false, error: { code: 'order_state', data: { state: 'store_credit_open', ...open }, message:
        "This leaves 10.00 open as store credit. Settle that in Medusa Admin. This till can't show the amount yet: update the app, then refund again." } })
    }
    for (const given of [{ openStoreCreditMinor: 999, openPaymentMinor: 0 }, { openStoreCreditMinor: 1000, openPaymentMinor: 1 }]) {
      expect(price({}, { ...right, ...given })).toMatchObject({ error: { code: 'amount_mismatch', data: { expectedMinor: 1500, serverMinor: 1500, ...open } } })
    }
    expect(price({}, { ...right, ...open })).toMatchObject({ ok: true, open })
  })

  it('names an amount that stays open on the payment too', () => {
    expect(price({ credit: 200, returned: { B: 1 } }, { lines: ask({ A: 2 }), totalMinor: 2000 })).toMatchObject({ error: { message:
      expect.stringContaining('This leaves 2.00 open as store credit and 3.00 open on the payment.') } })
  })
})

it('takes back an item priced 0 on its own, and answers both figures without what the customer still has', () => {
  const lines = [line('A', 2, GOODS.incl.A), line('B', 1, GOODS.incl.B, 1), line('gift', 1, [0, 0])]
  const request = { lines: ask({ gift: 1 }), totalMinor: 0 }
  // Card 15.00 and credit 10.00 less the 20.00 of 2 × A leaves the 5.00 of B.
  const open = { openStoreCreditMinor: 500, openPaymentMinor: 0 }
  expect(price({ lines }, request)).toMatchObject({ ok: true, totalMinor: 0, open })
  expect(price({ lines }, { ...request, openStoreCreditMinor: 400 })).toMatchObject({ error: { code: 'amount_mismatch', data: open } })
})

describe('row P: an order without store credit', () => {
  function random(seed: number) {
    let state = seed
    const next = () => {
      state = (state + 0x6d2b79f5) | 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
    return { int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)), chance: (p: number) => next() < p }
  }

  /** One order with earlier refunds, returns and a request; most are ordinary, some have drift or an Admin refund. */
  function randomInput(seed: number): PriceRefundInput {
    const { int, chance } = random(seed)
    const lines: RefundableLine[] = Array.from({ length: int(1, 4) }, (_, n) => {
      const quantity = int(1, 5), total = int(0, 20000), taxMinor = Math.round(total * int(0, 25) / 125)
      return { id: `l${n}`, quantity, netMinor: total - taxMinor, taxMinor, returnedQuantity: 0,
        ...(chance(0.8) && { grossMajor: ((total + (chance(0.3) ? int(-4, 4) / 10 : 0)) / 100).toFixed(4).replace('-', '') }), ...(chance(0.05) && { addedLater: true }) }
    })
    const shippingMinor = chance(0.4) ? int(1, 900) : 0
    const goods = lines.reduce((sum, entry) => sum + entry.netMinor + entry.taxMinor, 0)
    const linesMoneyMinor = Math.max(0, goods + (chance(0.3) ? int(-2, 2) : 0) + (chance(0.05) ? int(-500, 500) : 0))
    const paidMinor = linesMoneyMinor + shippingMinor
    let left = paidMinor
    const earlier: PriceRefundInput['earlier'] = []
    for (let row = chance(0.6) ? int(1, 2) : 0; row > 0; row--) {
      const taken = lines.flatMap(entry => {
        const free = entry.quantity - entry.returnedQuantity, quantity = Math.min(free, int(0, 2))
        if (!quantity) return []
        entry.returnedQuantity += quantity
        return [{ orderLineId: entry.id, quantity, restock: true, netMinor: Math.floor(entry.netMinor * quantity / entry.quantity), taxMinor: Math.floor(entry.taxMinor * quantity / entry.quantity) }]
      })
      const goodwill = chance(0.5) ? int(1, 400) : 0
      const totalMinor = Math.min(left, gross(taken) + goodwill)
      left -= totalMinor
      earlier.push({ lines: taken, shippingMinor: 0, medusaRefundId: chance(0.95) ? 'refund' : null, totalMinor })
    }
    for (const entry of lines) if (chance(0.05)) entry.returnedQuantity = Math.min(entry.quantity, entry.returnedQuantity + 1)
    const all = chance(0.5)
    const requestLines = lines.flatMap(entry => {
      const free = entry.quantity - entry.returnedQuantity, quantity = all ? free : int(0, free + (chance(0.05) ? 1 : 0))
      return quantity > 0 ? [{ orderLineId: entry.id, quantity, restock: chance(0.5) }] : []
    })
    return { lines, earlier, shippingMinor, linesMoneyMinor, paidMinor, decimals: 2, chargeCount: shippingMinor ? 1 : 0, refundableMoneyMinor: left,
      outsideRefundsMinor: chance(0.02) ? 100 : 0, unrecorded: chance(0.02) ? [{ commandId: 'c', totalMinor: 100 }] : [], paidLater: chance(0.05),
      request: { lines: requestLines, shippingMinor: chance(0.3) ? shippingMinor : 0, adjustmentMinor: chance(0.2) ? int(-300, 300) : 0, totalMinor: int(0, 2000) } }
  }

  it('answers 20,000 random orders byte for byte as before', () => {
    const hash = createHash('sha256')
    const seen = { ok: 0, refused: 0 }
    for (let seed = 1; seed <= 20_000; seed++) {
      const input = randomInput(seed)
      let answer = priceRefund(input)
      hash.update(JSON.stringify(answer))
      const serverMinor = answer.ok ? undefined : answer.error.data?.serverMinor
      if (typeof serverMinor === 'number') {
        answer = priceRefund({ ...input, request: { ...input.request, totalMinor: serverMinor } })
        hash.update(JSON.stringify(answer))
      }
      seen[answer.ok ? 'ok' : 'refused']++
    }
    expect(seen).toEqual({ ok: 15_140, refused: 4_860 })
    // Taken from price.ts at a62d35a3a, before store credit had rules.
    expect(hash.digest('hex')).toBe('65ef628c3eaaf6667968d88881266bea6406265604214ff2c7300b4123ac2e36')
  })
})
