import { MathBN } from '@medusajs/framework/utils'
import { connectorSplit, medusaSumMinor, priceRefund, refundMoneyMinor, refundRoundingMinor, takesEveryLine, type PriceRefundInput } from '../price'

const request = (overrides: Partial<PriceRefundInput['request']>): PriceRefundInput['request'] =>
  ({ lines: [], shippingMinor: 0, adjustmentMinor: 0, totalMinor: 0, ...overrides })
const line = { id: 'ordli_1', quantity: 3, returnedQuantity: 0, netMinor: 1000, taxMinor: 190 }
// The order's payment: the line's 1190 gross and 500 shipping.
const base: Omit<PriceRefundInput, 'request'> = { lines: [line], linesMoneyMinor: 1190, shippingMinor: 500, earlier: [], paidMinor: 1690, outsideRefundsMinor: 0, unrecorded: [], refundableMoneyMinor: 1690 }

describe('refundRoundingMinor', () => {
  const a = { id: 'a', quantity: 3, grossMajor: '30.00' }
  const b = { id: 'b', quantity: 1, grossMajor: '5.00' }
  const over = { orderLineId: a.id, quantity: 1, restock: false, netMinor: 841, taxMinor: 160 }
  const even = { ...over, netMinor: 840 }
  const other = { ...over, orderLineId: b.id, netMinor: 420, taxMinor: 81 }

  it('Q36: one cent over before a quantity increase leaves the unpaid five well above the threshold', () => {
    const earlier = [{ lines: [{ ...over, quantity: 2, netMinor: 1681, taxMinor: 320 }] }]
    const rounding = refundRoundingMinor(earlier, [{ ...a, quantity: 4, grossMajor: '40.00' }], 2)
    expect(rounding.toNumber()).toBe(1)
    expect(MathBN.gt(MathBN.sub(500, rounding), 0.5)).toBe(true)
  })

  it('Q37: paying 16.80 for a unit worth 16.805 gives no excess', () => {
    const earlier = [{ lines: [{ ...over, netMinor: 1520 }] }]
    expect(refundRoundingMinor(earlier, [{ ...a, quantity: 2, grossMajor: '33.61' }], 2).toNumber()).toBe(0)
  })

  it('Q38: a cent over on one line cancels a cent under on another', () => {
    const earlier = [{ lines: [over, { ...other, taxMinor: 79 }] }]
    expect(refundRoundingMinor(earlier, [a, b], 2).toNumber()).toBe(0)
  })

  it('Q39: a cent over on each of two lines adds up to two', () => {
    expect(refundRoundingMinor([{ lines: [over, other] }], [a, b], 2).toNumber()).toBe(2)
  })

  it('Q40: lowering the price from 1000 to 600 after a refund counts at most two', () => {
    expect(refundRoundingMinor([{ lines: [even] }], [{ ...a, grossMajor: '18.00' }], 2).toNumber()).toBe(2)
  })

  it('Q41: raising the price from 1000 to 1400 offsets a cent over on another line', () => {
    const earlier = [{ lines: [even, other] }]
    expect(refundRoundingMinor(earlier, [{ ...a, grossMajor: '42.00' }, b], 2).toNumber()).toBe(0)
  })

  it('Q46: a raised price takes at most two off the cents over on other lines', () => {
    const c = { ...b, id: 'c' }
    const d = { ...b, id: 'd' }
    const earlier = [{ lines: [even, other, { ...other, orderLineId: c.id }, { ...other, orderLineId: d.id }] }]
    expect(refundRoundingMinor(earlier, [{ ...a, grossMajor: '42.00' }, b, c, d], 2).toNumber()).toBe(1)
  })

  it('Q47: a line with no units left doesn\'t take anything off another line', () => {
    expect(refundRoundingMinor([{ lines: [even, other] }], [{ ...a, quantity: 0 }, b], 2).toNumber()).toBe(1)
  })

  it('Q42: an unknown gross, zero quantity or a missing line contributes nothing', () => {
    const earlier = [{ lines: [over] }]
    expect(refundRoundingMinor(earlier, [{ id: a.id, quantity: 3 }], 2).toNumber()).toBe(0)
    expect(refundRoundingMinor(earlier, [{ ...a, quantity: 0 }], 2).toNumber()).toBe(0)
    expect(refundRoundingMinor(earlier, [b], 2).toNumber()).toBe(0)
  })

  it('Q43: the excess is in minor units for zero and three decimal currencies', () => {
    const earlier = [{ lines: [over] }]
    expect(refundRoundingMinor(earlier, [{ ...a, grossMajor: '3000' }], 0).toNumber()).toBe(1)
    expect(refundRoundingMinor(earlier, [{ ...a, grossMajor: '3.000' }], 3).toNumber()).toBe(1)
  })

  it('Q44: refunds of 1000 and 1001 on separate rows count together for the same line', () => {
    expect(refundRoundingMinor([{ lines: [even] }, { lines: [over] }], [a], 2).toNumber()).toBe(1)
  })

  it('Q45: paying 1001 for a unit worth 10.005 leaves exactly half a cent', () => {
    expect(refundRoundingMinor([{ lines: [over] }], [{ ...a, grossMajor: '30.015' }], 2).toNumber()).toBe(0.5)
  })
})

describe('takesEveryLine', () => {
  const lines = [line, { ...line, id: 'other', quantity: 1 }]
  const unit = { orderLineId: line.id, quantity: 1, restock: false, netMinor: 10, taxMinor: 0 }
  const earlier = [{ lines: [unit] }, { lines: [unit, { ...unit, orderLineId: 'other' }] }]

  it('counts units across earlier rows as well as the request', () => {
    expect(takesEveryLine(lines, earlier, [unit])).toBe(true)
  })

  it('is false when even one line is short by one', () => {
    expect(takesEveryLine(lines, [{ lines: [unit, unit] }], [unit])).toBe(false)
  })

  it('is false for an empty request even if earlier rows cover all units', () => {
    expect(takesEveryLine(lines, [...earlier, { lines: [unit] }], [])).toBe(false)
  })
})

describe('priceRefund (pos priceRefund on the connector split, ADR 0026 decision 5)', () => {
  it("P1: prices from the connector's round(gross − tax), not round(gross) − round(tax)", () => {
    // gross 10.004, tax 1.665 at 2 decimals: the two rules split the same 1000 differently.
    expect(connectorSplit('10.004', '1.665', 2)).toEqual({ netMinor: 834, taxMinor: 166 })
    const listRule = { netMinor: medusaSumMinor(2, ['10.004']) - medusaSumMinor(2, ['1.665']), taxMinor: medusaSumMinor(2, ['1.665']) }
    expect(listRule).toEqual({ netMinor: 833, taxMinor: 167 })
    const lines = [{ id: 'ordli_1', quantity: 3, returnedQuantity: 0, ...connectorSplit('10.004', '1.665', 2) }]
    const one = [{ orderLineId: 'ordli_1', quantity: 1, restock: true }]
    // One unit of three: connector 278 + 55 = 333; the list rule would give 278 + 56 = 334.
    expect(priceRefund({ ...base, lines, linesMoneyMinor: 1000, request: request({ lines: one, totalMinor: 333 }) }))
      .toEqual({ ok: true, totalMinor: 333, lines: [{ orderLineId: 'ordli_1', quantity: 1, restock: true, netMinor: 278, taxMinor: 55 }] })
    expect(priceRefund({ ...base, lines, linesMoneyMinor: 1000, request: request({ lines: one, totalMinor: 334 }) })).toEqual({ ok: false, error: {
      code: 'amount_mismatch', message: "The refund total differs from the store's.", data: { expectedMinor: 334, serverMinor: 333 } } })
    // The spec's example (10.005 / 1.6675) rounds to the same split under both rules.
    expect(connectorSplit('10.005', '1.6675', 2)).toEqual({ netMinor: 834, taxMinor: 167 })
  })

  it('sums decimals exactly, also with exponents and zero-decimal currencies', () => {
    expect(medusaSumMinor(2, ['0.1', '0.2'], ['0.3'])).toBe(0)
    expect(medusaSumMinor(2, ['-1.005'])).toBe(-101)
    expect(medusaSumMinor(2, [1e-7, '1.5e1'])).toBe(1500)
    expect(medusaSumMinor(0, ['1999.5'])).toBe(2000)
    expect(() => medusaSumMinor(2, ['abc'])).toThrow(RangeError)
  })

  it('P2: three one-unit refunds of a 3-unit line add up to its net and tax exactly', () => {
    const earlier: PriceRefundInput['earlier'] = []
    const taken: { netMinor: number; taxMinor: number }[] = []
    let refundableMoneyMinor = 1690
    for (const totalMinor of [396, 398, 396]) {
      const result = priceRefund({ ...base, earlier, refundableMoneyMinor,
        request: request({ lines: [{ orderLineId: 'ordli_1', quantity: 1, restock: true }], totalMinor }) })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      taken.push(result.lines[0])
      refundableMoneyMinor -= result.totalMinor
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_1' })
    }
    expect(taken.map(({ netMinor, taxMinor }) => [netMinor, taxMinor])).toEqual([[333, 63], [334, 64], [333, 63]])
    expect(taken.reduce((sum, row) => sum + row.netMinor, 0)).toBe(1000)
    expect(taken.reduce((sum, row) => sum + row.taxMinor, 0)).toBe(190)
  })

  it('P3: a quantity above the refundable one, or an unknown line, is quantity_exceeds', () => {
    const earlier = [{ lines: [{ orderLineId: 'ordli_1', quantity: 2, restock: true, netMinor: 667, taxMinor: 127 }], shippingMinor: 0, medusaRefundId: 'refund_1' }]
    expect(priceRefund({ ...base, earlier, request: request({ totalMinor: 1, lines: [
      { orderLineId: 'ordli_1', quantity: 2, restock: true }, { orderLineId: 'ordli_x', quantity: 1, restock: false },
    ] }) })).toEqual({ ok: false, error: { code: 'quantity_exceeds',
      message: 'A line asks for more than its refundable quantity, or is not on the order.',
      data: { lines: [{ orderLineId: 'ordli_1', quantity: 2, refundableQuantity: 1 }, { orderLineId: 'ordli_x', quantity: 1, refundableQuantity: 0 }] } } })
  })

  it('refuses shipping above what is left, a total above the money left, and nothing to refund', () => {
    const shippingDone = [{ lines: [], shippingMinor: 300, medusaRefundId: 'refund_1' }]
    expect(priceRefund({ ...base, earlier: shippingDone, request: request({ shippingMinor: 300, totalMinor: 300 }) }))
      .toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { expectedMinor: 300, serverMinor: 200 } } })
    expect(priceRefund({ ...base, earlier: shippingDone, request: request({ shippingMinor: 200, totalMinor: 200 }) }))
      .toEqual({ ok: true, lines: [], totalMinor: 200 })
    expect(priceRefund({ ...base, refundableMoneyMinor: 250, request: request({ shippingMinor: 300, totalMinor: 300 }) }))
      .toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { expectedMinor: 300, serverMinor: 250 } } })
    expect(priceRefund({ ...base, request: request({ adjustmentMinor: 50, totalMinor: 50 }) })).toEqual({ ok: true, lines: [], totalMinor: 50 })
    for (const input of [{ ...base, request: request({}) }, { ...base, linesMoneyMinor: null, refundableMoneyMinor: null, request: request({ shippingMinor: 1, totalMinor: 1 }) },
      { ...base, request: request({ adjustmentMinor: 0, shippingMinor: 0, lines: [], totalMinor: 0 }) }]) {
      expect(priceRefund(input)).toMatchObject({ ok: false, error: { code: 'nothing_to_refund' } })
    }
  })
})

describe('an order paid in Medusa Admin after the sale (#2228)', () => {
  const unpaid = { ...base, linesMoneyMinor: null, paidMinor: null, refundableMoneyMinor: null }
  const asks = request({ adjustmentMinor: 476, totalMinor: 476 })
  const refused = (message: string) => ({ ok: false, error: { code: 'nothing_to_refund', message } })
  const today = refused('There is nothing to refund on this order.')

  it('T1: names Medusa Admin when only later money is left, whatever the request asks for', () => {
    for (const asked of [asks, request({ shippingMinor: 1, totalMinor: 1 }), request({ lines: [{ orderLineId: 'ordli_1', quantity: 1, restock: true }] })]) {
      expect(priceRefund({ ...unpaid, paidLater: true, request: asked })).toEqual(refused('This order was paid in Medusa Admin after the sale. Refund it there.'))
    }
  })

  it('T2: without later money there is nothing to refund', () => {
    expect(priceRefund({ ...unpaid, paidLater: false, request: asks })).toEqual(today)
    expect(priceRefund({ ...unpaid, request: asks })).toEqual(today)
  })

  it("T3: later money does not change the price of an order with its own sale's money", () => {
    expect(priceRefund({ ...base, paidLater: true, request: asks })).toEqual({ ok: true, lines: [], totalMinor: 476 })
  })

  it('T4: an empty request has nothing to refund', () => {
    expect(priceRefund({ ...unpaid, paidLater: true, request: request({}) })).toEqual(today)
  })

  it('T5: a refund made outside the till is refused first', () => {
    expect(priceRefund({ ...unpaid, paidLater: true, outsideRefundsMinor: 1, request: asks }))
      .toMatchObject({ ok: false, error: { code: 'order_state', data: { reason: 'refunded_outside_till' } } })
  })

  describe('a sale whose card payment failed and stayed open (#2238)', () => {
    const oneUnit = request({ lines: [{ orderLineId: 'ordli_1', quantity: 1, restock: true }], totalMinor: 1000 })
    const cardFailed = refused("This sale's card payment failed. If the customer paid another way after that, refund it in Medusa Admin. If not, there is no money to give back.")
    const tooMuch = (serverMinor: number) => ({ ok: false, error: { code: 'amount_mismatch',
      message: 'The refund is more than the money the order has left to refund.', data: { expectedMinor: 1000, serverMinor } } })
    // linesMoneyMinor counts the failed payment's amount; the money figures count only what was captured.
    const failed = { ...base, lines: [{ ...line, quantity: 1, netMinor: 840, taxMinor: 160 }], linesMoneyMinor: 1000, shippingMinor: 0,
      paidMinor: 0, refundableMoneyMinor: 0, paidLater: true, cardPaymentsFailed: true }
    const free = { orderLineId: 'ordli_free', quantity: 1, restock: true }
    const oneUnitQuote = request({ lines: [{ orderLineId: 'ordli_1', quantity: 1, restock: true }], totalMinor: 0 })
    const inAdmin = refused('This order was paid in Medusa Admin after the sale. Refund it there.')

    it.each<[string, Partial<PriceRefundInput>, PriceRefundInput['request'], unknown]>([
      ['F1: one unit', {}, oneUnit, cardFailed],
      ['F2: an adjustment only', {}, asks, cardFailed],
      ['F3: an empty request', {}, request({}), today],
      ['F4: no later money', { paidLater: false }, oneUnit, tooMuch(0)],
      ['F5: another part of the sale was paid', { paidMinor: 400, refundableMoneyMinor: 400 }, oneUnit, tooMuch(400)],
      ['F5b: that part was refunded since', { paidMinor: 400, refundableMoneyMinor: 0 }, oneUnit, tooMuch(0)],
      ['F6: the card payment was captured', { paidMinor: 1000, refundableMoneyMinor: 1000 }, oneUnit,
        { ok: true, totalMinor: 1000, lines: [{ orderLineId: 'ordli_1', quantity: 1, restock: true, netMinor: 840, taxMinor: 160 }] }],
      ['F7: a refund made outside the till', { outsideRefundsMinor: 1 }, oneUnit, { ok: false, error: { code: 'order_state',
        message: 'This order has a refund made outside the till (Medusa shows more refunded than the till recorded). Finish it in Medusa Admin.',
        data: { reason: 'refunded_outside_till', outsideMinor: 1 } } }],
      ['F8: a card payment is still being checked', { cardPaymentsFailed: false }, oneUnit, tooMuch(0)],
      ['F9: a return of only a free item', { lines: [...failed.lines, { ...line, id: 'ordli_free', quantity: 1, netMinor: 0, taxMinor: 0 }] },
        request({ lines: [free] }), { ok: true, totalMinor: 0, lines: [{ ...free, netMinor: 0, taxMinor: 0 }] }],
    ])('%s', (_name, input, asked, answer) => {
      expect(priceRefund({ ...failed, ...input, request: asked })).toEqual(answer)
    })

    // #2253: a cancelled payment is not one of the sale's own any more, so the money figures are null.
    it.each<[string, Partial<PriceRefundInput>, unknown]>([
      ['K1: the failed card payment was cancelled', { cardPaymentsFailed: true }, cardFailed],
      ['K2: no card payment failed', { cardPaymentsFailed: false }, inAdmin],
      ['K2b: nothing is known about card payments', {}, inAdmin],
      ['K3: the failed card payment was cancelled, no later money', { cardPaymentsFailed: true, paidLater: false }, today],
    ])('no own payment, %s', (_name, input, answer) => {
      for (const asked of [oneUnitQuote, oneUnit]) expect(priceRefund({ ...unpaid, paidLater: true, ...input, request: asked })).toEqual(answer)
    })
  })
})

// The remainder rule (ADR 0026 decision 5, desk ruling 2026-11-23): three one-unit lines at 0.99 ex 19% (gross 1.1781 each),
// paid 3.53. Each line prices at 1.18, so the per-line sum is 3.54, one more than was paid.
describe('the last units take the remainder', () => {
  const lines = ['ordli_a', 'ordli_b', 'ordli_c'].map(id => ({ id, quantity: 1, returnedQuantity: 0, ...connectorSplit('1.1781', '0.1881', 2) }))
  const order = { lines, linesMoneyMinor: 353, shippingMinor: 0, earlier: [] as PriceRefundInput['earlier'], paidMinor: 353, outsideRefundsMinor: 0, unrecorded: [], refundableMoneyMinor: 353 }
  const take = (...ids: string[]) => ids.map(orderLineId => ({ orderLineId, quantity: 1, restock: true }))

  it('R1: refunding all three lines prices at 353, the payment, not the per-line 354', () => {
    expect(lines[0]).toMatchObject({ netMinor: 99, taxMinor: 19 })
    const perLine = lines.reduce((sum, line) => sum + line.netMinor + line.taxMinor, 0)
    expect(perLine).toBe(354)
    const result = priceRefund({ ...order, request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 353 }) })
    // The one-unit difference goes on the net of the request's last line, so the lines still sum to the total.
    expect(result).toEqual({ ok: true, totalMinor: 353, lines: [
      { orderLineId: 'ordli_a', quantity: 1, restock: true, netMinor: 99, taxMinor: 19 },
      { orderLineId: 'ordli_b', quantity: 1, restock: true, netMinor: 99, taxMinor: 19 },
      { orderLineId: 'ordli_c', quantity: 1, restock: true, netMinor: 98, taxMinor: 19 },
    ] })
    // The till's per-line 354 is more than was paid: refused with the server's 353.
    expect(priceRefund({ ...order, request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 354 }) }))
      .toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { expectedMinor: 354, serverMinor: 353 } } })
  })

  it('R2: two lines price at the per-line 236; the last line then takes the remainder, 117; together 353', () => {
    const first = priceRefund({ ...order, request: request({ lines: take('ordli_a', 'ordli_b'), totalMinor: 236 }) })
    expect(first).toMatchObject({ ok: true, totalMinor: 236 })
    const earlier = [{ lines: take('ordli_a', 'ordli_b').map(line => ({ ...line, netMinor: 99, taxMinor: 19 })), shippingMinor: 0, medusaRefundId: 'refund_1' }]
    const last = priceRefund({ ...order, earlier, refundableMoneyMinor: 353 - 236,
      request: request({ lines: take('ordli_c'), totalMinor: 117 }) })
    expect(last).toEqual({ ok: true, totalMinor: 117,
      lines: [{ orderLineId: 'ordli_c', quantity: 1, restock: true, netMinor: 98, taxMinor: 19 }] })
    expect((first as { totalMinor: number }).totalMinor + (last as { totalMinor: number }).totalMinor).toBe(353)
  })

  it('R2b: one line, then the last two lines take the remainder: 118 then 235', () => {
    const first = priceRefund({ ...order, request: request({ lines: take('ordli_a'), totalMinor: 118 }) })
    expect(first).toEqual({ ok: true, totalMinor: 118, lines: [{ orderLineId: 'ordli_a', quantity: 1, restock: true, netMinor: 99, taxMinor: 19 }] })
    const earlier = [{ lines: take('ordli_a').map(line => ({ ...line, netMinor: 99, taxMinor: 19 })), shippingMinor: 0, medusaRefundId: 'refund_1' }]
    const last = priceRefund({ ...order, earlier, refundableMoneyMinor: 353 - 118,
      request: request({ lines: take('ordli_b', 'ordli_c'), totalMinor: 235 }) })
    // The share -1 goes on the net of the request's last line, c.
    expect(last).toEqual({ ok: true, totalMinor: 235, lines: [
      { orderLineId: 'ordli_b', quantity: 1, restock: true, netMinor: 99, taxMinor: 19 },
      { orderLineId: 'ordli_c', quantity: 1, restock: true, netMinor: 98, taxMinor: 19 },
    ] })
  })

  it('D-drift (R3): a remainder more than one minor unit per line from the per-line sum is order_state', () => {
    // 3 lines allow 3 units: 351 (3 below 354) is rounding, 350 (4 below) is not.
    expect(priceRefund({ ...order, linesMoneyMinor: 351, refundableMoneyMinor: 351, request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 351 }) }))
      .toMatchObject({ ok: true, totalMinor: 351 })
    expect(priceRefund({ ...order, linesMoneyMinor: 350, refundableMoneyMinor: 350, request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 350 }) }))
      .toEqual({ ok: false, error: { code: 'order_state', message: expect.any(String), data: { state: 'money_drift' } } })
    expect(priceRefund({ ...order, linesMoneyMinor: 358, refundableMoneyMinor: 358, request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 358 }) }))
      .toEqual({ ok: false, error: { code: 'order_state', message: expect.any(String), data: { state: 'money_drift' } } })
  })

  it('A-fee: the three product lines take 353 of the 472 payment, excluding the gross 119 fee', () => {
    // The line money comes from the order's raw figures, so a fee left in it (472 against 354) would be money drift.
    const money = refundMoneyMinor(2, '4.72', [], ['1.19'])
    expect(money).toEqual({ linesMoneyMinor: 353, shippingMinor: 0, linesMoneyExactMajor: '3.53', chargeCount: 1 })
    expect(priceRefund({ ...order, ...money, refundableMoneyMinor: 472,
      request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 353 }) }))
      .toEqual({ ok: true, totalMinor: 353, lines: [
        { ...take('ordli_a')[0], netMinor: 99, taxMinor: 19 }, { ...take('ordli_b')[0], netMinor: 99, taxMinor: 19 },
        { ...take('ordli_c')[0], netMinor: 98, taxMinor: 19 },
      ] })
  })

  it('A-goodwill: an earlier adjustment of 1 never enters the lines remainder', () => {
    const earlier = [{ lines: [], shippingMinor: 0, adjustmentMinor: 1, totalMinor: 1, medusaRefundId: 'refund_1' }]
    expect(priceRefund({ ...order, shippingMinor: 500, earlier, refundableMoneyMinor: 852,
      request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 353 }) }))
      .toMatchObject({ ok: true, totalMinor: 353 })
  })

  it('A-withheld: an earlier 118 line with adjustment -3 and total 115 leaves 235 in line money', () => {
    const earlier = [{ lines: [{ ...take('ordli_a')[0], netMinor: 99, taxMinor: 19 }],
      shippingMinor: 0, adjustmentMinor: -3, totalMinor: 115, medusaRefundId: 'refund_1' }]
    expect(priceRefund({ ...order, earlier, refundableMoneyMinor: 238,
      request: request({ lines: take('ordli_b', 'ordli_c'), totalMinor: 235 }) }))
      .toEqual({ ok: true, totalMinor: 235, lines: [
        { ...take('ordli_b')[0], netMinor: 99, taxMinor: 19 }, { ...take('ordli_c')[0], netMinor: 98, taxMinor: 19 },
      ] })
  })

  it('B-free-last: the -1 goes on the earlier net when the last line is free; no net is negative', () => {
    const withFree = [lines[0], { ...lines[1], netMinor: 0, taxMinor: 0 }]
    const result = priceRefund({ ...order, lines: withFree, linesMoneyMinor: 117, refundableMoneyMinor: 117,
      request: request({ lines: take('ordli_a', 'ordli_b'), totalMinor: 117 }) })
    expect(result).toEqual({ ok: true, totalMinor: 117, lines: [
      { ...take('ordli_a')[0], netMinor: 98, taxMinor: 19 }, { ...take('ordli_b')[0], netMinor: 0, taxMinor: 0 },
    ] })
    if (!result.ok) throw new Error(JSON.stringify(result.error))
    expect(result.lines.every(line => line.netMinor >= 0)).toBe(true)
  })

  it('B-largest: +2 with no covering net goes on the largest, ties to the later line', () => {
    const small = lines.map((line, index) => ({ ...line, netMinor: index === 2 ? 0 : 1, taxMinor: 0 }))
    expect(priceRefund({ ...order, lines: small, linesMoneyMinor: 4, refundableMoneyMinor: 4,
      request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 4 }) }))
      .toEqual({ ok: true, totalMinor: 4, lines: [
        { ...take('ordli_a')[0], netMinor: 1, taxMinor: 0 }, { ...take('ordli_b')[0], netMinor: 3, taxMinor: 0 },
        { ...take('ordli_c')[0], netMinor: 0, taxMinor: 0 },
      ] })
  })

  it('N1-tax: a negative difference no net covers goes on the largest gross tax, ties later', () => {
    expect(priceRefund({ ...order, lines: lines.map(line => ({ ...line, netMinor: 0, taxMinor: 1 })), linesMoneyMinor: 2,
      request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 2 }) }))
      .toEqual({ ok: true, totalMinor: 2, lines: [
        { ...take('ordli_a')[0], netMinor: 0, taxMinor: 1 }, { ...take('ordli_b')[0], netMinor: 0, taxMinor: 1 },
        { ...take('ordli_c')[0], netMinor: 0, taxMinor: 0 },
      ] })
  })

  it('N1-largest-gross: the later of the largest gross lines takes the negative difference on tax', () => {
    expect(priceRefund({ ...order, lines: lines.map((line, index) => ({ ...line, netMinor: 0, taxMinor: index === 1 ? 1 : 2 })),
      linesMoneyMinor: 4, request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 4 }) }))
      .toEqual({ ok: true, totalMinor: 4, lines: [
        { ...take('ordli_a')[0], netMinor: 0, taxMinor: 2 }, { ...take('ordli_b')[0], netMinor: 0, taxMinor: 1 },
        { ...take('ordli_c')[0], netMinor: 0, taxMinor: 1 },
      ] })
  })

  it('N1-948-free-line: three single refunds take 354 within the payment cap; the free last line is a stock-only return (#546)', () => {
    const shipped = { ...order, lines: [...lines, { id: 'ordli_z', quantity: 1, returnedQuantity: 0, netMinor: 0, taxMinor: 0 }], shippingMinor: 595 }
    const earlier: PriceRefundInput['earlier'] = []
    const totals: number[] = []
    for (const id of ['ordli_a', 'ordli_b', 'ordli_c']) {
      const result = priceRefund({ ...shipped, earlier, refundableMoneyMinor: 948 - totals.reduce((sum, total) => sum + total, 0),
        request: request({ lines: take(id), totalMinor: 118 }) })
      expect(result).toEqual({ ok: true, totalMinor: 118, lines: [{ ...take(id)[0], netMinor: 99, taxMinor: 19 }] })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_1' })
      totals.push(result.totalMinor)
    }
    const total = totals.reduce((sum, amount) => sum + amount, 0)
    expect(total).toBe(354)
    expect(total).toBeLessThanOrEqual(948)
    expect(priceRefund({ ...shipped, earlier, refundableMoneyMinor: 948 - total,
      request: request({ lines: take('ordli_z'), totalMinor: 0 }) }))
      .toEqual({ ok: true, totalMinor: 0, lines: [{ ...take('ordli_z')[0], netMinor: 0, taxMinor: 0 }] })
  })

  it('N1-dropped: a difference within the bound that neither net nor target tax covers is dropped', () => {
    expect(priceRefund({ ...order, lines: lines.map(line => ({ ...line, netMinor: 1, taxMinor: 0 })), linesMoneyMinor: 1,
      request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 3 }) }))
      .toEqual({ ok: true, totalMinor: 3, lines: [
        { ...take('ordli_a')[0], netMinor: 1, taxMinor: 0 }, { ...take('ordli_b')[0], netMinor: 1, taxMinor: 0 },
        { ...take('ordli_c')[0], netMinor: 1, taxMinor: 0 },
      ] })
  })

  it('N1-dropped-cap: four 0.006 lines drop -2 (4 against a cap of 2); the total is refused, never above the money left', () => {
    const tiny = ['ordli_a', 'ordli_b', 'ordli_c', 'ordli_d'].map(id => ({ id, quantity: 1, returnedQuantity: 0, ...connectorSplit('0.006', '0.00096', 2) }))
    expect(tiny[0]).toMatchObject({ netMinor: 1, taxMinor: 0 })
    const money = refundMoneyMinor(2, '0.024', [], [])
    expect(money).toEqual({ linesMoneyMinor: 2, shippingMinor: 0, linesMoneyExactMajor: '0.024', chargeCount: 0 })
    const price = (totalMinor: number) => priceRefund({ ...order, lines: tiny, ...money, paidMinor: 2, refundableMoneyMinor: 2,
      request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c', 'ordli_d'), totalMinor }) })
    // The dropped difference prices the lines at 4; the cap refuses 4, and the cap's 2 is not the price (#547).
    expect(price(4)).toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { expectedMinor: 4, serverMinor: 2 } } })
    expect(price(2)).toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { expectedMinor: 2, serverMinor: 4 } } })
    for (let totalMinor = 0; totalMinor <= 6; totalMinor++) expect(price(totalMinor)).toMatchObject({ ok: false })
  })

  it('a full refund that also takes the shipping prices the lines at the money left less the shipping left', () => {
    const shipped = { ...order, shippingMinor: 500, refundableMoneyMinor: 853 }
    expect(priceRefund({ ...shipped, request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), shippingMinor: 500, totalMinor: 853 }) }))
      .toMatchObject({ ok: true, totalMinor: 853 })
    // Shipping kept for a later refund: the lines take 853 less the 500 still unrefunded.
    expect(priceRefund({ ...shipped, request: request({ lines: take('ordli_a', 'ordli_b', 'ordli_c'), totalMinor: 353 }) }))
      .toMatchObject({ ok: true, totalMinor: 353 })
  })
})

// ADR 0026 decision 5 (2026-11-24): the till sees each shipping method's and fee's own rounded gross, so the store rounds
// them per item. Every case has one product line at 10.00 ex 19% (gross 11.90, tax 1.90: net 1000, tax 190).
describe('refundMoneyMinor rounds shipping and fees per item', () => {
  const lines = [{ id: 'ordli_1', quantity: 1, returnedQuantity: 0, ...connectorSplit('11.9', '1.9', 2) }]
  const fullRefund = (money: { linesMoneyMinor: number | null; shippingMinor: number }, paymentMinor: number, totalMinor: number) =>
    priceRefund({ lines, ...money, earlier: [], paidMinor: paymentMinor, outsideRefundsMinor: 0, unrecorded: [], refundableMoneyMinor: paymentMinor,
      request: request({ lines: [{ orderLineId: 'ordli_1', quantity: 1, restock: true }], shippingMinor: money.shippingMinor, totalMinor }) })
  // [name, payment, shipping raws, fee raws, linesMoney, shipping, the till's full-refund total (payment less fees), exact line money]
  const cases: [string, string, string[], string[], number, number, number, string][] = [
    ['one 4.50 ex 19% shipping (5.355), paid 17.26: lines 1726 − 536', '17.26', ['5.355'], [], 1190, 536, 1726, '11.905'],
    ['two 1.02 ex 19% shippings (1.2138 each), paid 14.33: lines 1433 − 121 − 121', '14.33', ['1.2138', '1.2138'], [], 1191, 242, 1433, '11.9024'],
    ['a 1.02 ex 19% shipping and a 1.02 ex 19% fee, paid 14.33: lines 1433 − 121 − 121', '14.33', ['1.2138'], ['1.2138'], 1191, 121, 1312, '11.9024'],
    ['a 4.50 ex 19% fee (5.355), paid 17.26: lines 1726 − 536', '17.26', [], ['5.355'], 1190, 0, 1190, '11.905'],
    ['whole-cent raws are unchanged: two 2.50 shippings and a 1.19 fee, paid 18.09', '18.09', ['2.5', '2.5'], ['1.19'], 1190, 500, 1690, '11.9'],
  ]

  it.each(cases)('%s', (_name, payment, shipping, fees, linesMoneyMinor, shippingMinor, totalMinor, linesMoneyExactMajor) => {
    const money = refundMoneyMinor(2, payment, shipping, fees)
    expect(money).toEqual({ linesMoneyMinor, shippingMinor, linesMoneyExactMajor, chargeCount: shipping.length + fees.length })
    // The till's full refund: every line at full quantity, all the shipping, adjustment 0; fees stay with the store.
    expect(totalMinor).toBe(medusaSumMinor(2, [payment]) - fees.reduce((sum, fee) => sum + medusaSumMinor(2, [fee]), 0))
    expect(fullRefund(money, medusaSumMinor(2, [payment]), totalMinor)).toMatchObject({ ok: true, totalMinor })
  })

  it("the 17.26 sale's full refund was refused under one rounding over the raw sum (1191 + 536 = 1727 > 1726 paid)", () => {
    const oneRounding = { linesMoneyMinor: 1191, shippingMinor: 536 }
    expect(fullRefund(oneRounding, 1726, 1726)).toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { serverMinor: 1727 } } })
    expect(fullRefund(oneRounding, 1726, 1727)).toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { serverMinor: 1726 } } })
  })

  it('an order with no payment has no line money', () => {
    expect(refundMoneyMinor(2, null, ['5.355'], ['1.19'])).toEqual({ linesMoneyMinor: null, shippingMinor: 536, linesMoneyExactMajor: null, chargeCount: 2 })
  })

  it('subtracts exact shipping and fees for the cap while retaining the rounded till amounts', () => {
    expect(refundMoneyMinor(2, '15.74', ['3.9627'], [])).toEqual({ linesMoneyMinor: 1178, shippingMinor: 396, linesMoneyExactMajor: '11.7773', chargeCount: 1 })
    expect(refundMoneyMinor(2, '20', ['1.005'], ['0.333']).linesMoneyExactMajor).toBe('18.662')
  })

  it('returns null for negative exact line money', () => {
    expect(refundMoneyMinor(2, '1', ['1.001'], []).linesMoneyExactMajor).toBeNull()
  })
})

// #547 (desk 2026-11-24): the 3.53 sale (3 × 0.99 ex 19%) after earlier goodwill no row puts on a line is refunded at what
// is left. The goodwill row is recorded (medusaRefundId set), so the cap C is the payment less the goodwill.
describe('the goodwill clamp (#547)', () => {
  const lines = ['ordli_a', 'ordli_b', 'ordli_c'].map(id => ({ id, quantity: 1, returnedQuantity: 0, ...connectorSplit('1.1781', '0.1881', 2) }))
  const all = lines.map(({ id }) => ({ orderLineId: id, quantity: 1, restock: true }))
  const goodwillRow = (medusaRefundId: string | null = 'refund_g') => ({ lines: [], shippingMinor: 0, medusaRefundId })
  const sale = (goodwillMinor: number, extra: Partial<PriceRefundInput> = {}): Omit<PriceRefundInput, 'request'> => ({ lines,
    linesMoneyMinor: 353, shippingMinor: 0, paidMinor: 353, earlier: [goodwillRow()], outsideRefundsMinor: 0, unrecorded: [], refundableMoneyMinor: 353 - goodwillMinor,
    ...extra })
  const priced = (net: number[], tax = [19, 19, 19]) => all.map((entry, n) => ({ ...entry, netMinor: net[n], taxMinor: tax[n] }))
  const refused = (message: string, expectedMinor: number, serverMinor: number) => ({ ok: false, error: { code: 'amount_mismatch', message, data: { expectedMinor, serverMinor } } })
  const cap = 'The refund is more than the money the order has left to refund.'
  const differs = "The refund total differs from the store's."
  const outside = (outsideMinor: number) => ({ ok: false, error: { code: 'order_state', data: { reason: 'refunded_outside_till', outsideMinor },
    message: 'This order has a refund made outside the till (Medusa shows more refunded than the till recorded). Finish it in Medusa Admin.' } })
  // #571: the till's own refund that moved money but has no medusa_refund_id yet.
  const pending = (outsideMinor: number, commandIds: string[]) => ({ ok: false, error: { code: 'order_state',
    data: { reason: 'refund_pending_resolve', outsideMinor, commandIds }, message: `An earlier refund of this order moved money but is not recorded yet (command ${
      commandIds.join(', ')}). Finish it with tally-ledger-resolve <command> apply <medusaRefundId>, or resume, then refund again.` } })
  // The order with 5.95 gross shipping, paid 9.48, and 0.01 goodwill refunded.
  const shipped = (earlier = [goodwillRow()], refundableMoneyMinor = 947) => sale(1, { shippingMinor: 595, paidMinor: 948, earlier, refundableMoneyMinor })

  it('clamp: till goodwill 1', () => {
    // N1 puts 353 on the lines (the last 0.99 net is 0.98); the clamp takes O = 1 off the later 118 line's net.
    expect(priceRefund({ ...sale(1), request: request({ lines: all, totalMinor: 352 }) })).toEqual({ ok: true, totalMinor: 352, lines: priced([99, 98, 98]) })
  })

  it('clamp: O equals G', () => {
    // O = 5 of 353: floors 1, 1, 1 (remainders 237, 237, 232); the 2 units left go to the two 118 lines.
    expect(priceRefund({ ...sale(5), request: request({ lines: all, totalMinor: 348 }) })).toEqual({ ok: true, totalMinor: 348, lines: priced([97, 97, 97]) })
  })

  it('clamp: O above G refuses', () => {
    // A full-lines overrun beyond the goodwill needs an N1 difference that was dropped: three 0.01 lines priced at 3 on a
    // payment of 2 (1 shipping), 1 goodwill. O = 3 − 1 = 2, G = 2 − 1 = 1.
    const tiny = lines.map(entry => ({ ...entry, netMinor: 1, taxMinor: 0 }))
    expect(priceRefund({ ...sale(1, { lines: tiny, linesMoneyMinor: 1, shippingMinor: 1, paidMinor: 2, refundableMoneyMinor: 1 }),
      request: request({ lines: all, totalMinor: 3 }) })).toEqual(refused(cap, 3, 1))
  })

  it('clamp: shipping kept, lines take O', () => {
    expect(priceRefund({ ...shipped(), request: request({ lines: all, shippingMinor: 595, totalMinor: 947 }) })).toEqual({ ok: true, totalMinor: 947, lines: priced([99, 98, 98]) })
    expect(priceRefund({ ...shipped(), request: request({ lines: all, shippingMinor: 595, totalMinor: 948 }) })).toEqual(refused(differs, 948, 947))
  })

  it('item 2: shipping after goodwill', () => {
    expect(priceRefund({ ...shipped(), request: request({ shippingMinor: 595, totalMinor: 595 }) })).toEqual({ ok: true, totalMinor: 595, lines: [] })
    expect(priceRefund({ ...shipped(), request: request({ shippingMinor: 596, totalMinor: 596 }) })).toEqual(refused('The shipping refunded is more than the order has left to refund.', 596, 595))
  })

  it('shipping added after the sale is refunded in Medusa Admin', () => {
    const later = { ...shipped(), shippingAddedLater: true }
    expect(priceRefund({ ...later, request: request({ shippingMinor: 595, totalMinor: 595 }) })).toEqual({ ok: true, totalMinor: 595, lines: [] })
    expect(priceRefund({ ...later, request: request({ shippingMinor: 596, totalMinor: 596 }) })).toEqual({ ok: false, error: { code: 'order_state',
      message: 'This shipping was added in Medusa Admin. Refund it there.', data: { reason: 'shipping_added_later' } } })
  })

  it('item 2: lines after goodwill and shipping', () => {
    const earlier = [goodwillRow(), { lines: [], shippingMinor: 595, medusaRefundId: 'refund_s' }]
    expect(priceRefund({ ...shipped(earlier, 352), request: request({ lines: all, totalMinor: 352 }) })).toEqual({ ok: true, totalMinor: 352, lines: priced([99, 98, 98]) })
  })

  it('clamp: unrecorded row blocks the clamp', () => {
    // A goodwill row with no Medusa refund recorded is held back twice (N3): C = 353 − 1 − 1 = 351, G = 2 is not goodwill.
    const unrecorded = sale(2, { earlier: [goodwillRow(null)] })
    expect(priceRefund({ ...unrecorded, request: request({ lines: all, totalMinor: 351 }) })).toEqual(refused(differs, 351, 353))
    expect(priceRefund({ ...unrecorded, request: request({ lines: all, totalMinor: 353 }) })).toEqual(refused(cap, 353, 351))
  })

  it('clamp: no lines, no clamp', () => {
    expect(priceRefund({ ...sale(5), request: request({ adjustmentMinor: 350, totalMinor: 350 }) })).toEqual(refused(cap, 350, 348))
  })

  it('clamp: a Medusa return beyond the rows blocks it', () => {
    const returnedLines = lines.map((entry, n) => ({ ...entry, returnedQuantity: n === 0 ? 1 : 0 }))
    const returned = sale(1, { lines: returnedLines })
    // #565: the Medusa return takes line a out of a Refund all before the clamp is reached.
    expect(priceRefund({ ...returned, request: request({ lines: all, totalMinor: 352 }) })).toEqual({ ok: false, error: { code: 'quantity_exceeds',
      message: 'A line asks for more than its refundable quantity, or is not on the order.',
      data: { lines: [{ orderLineId: 'ordli_a', quantity: 1, refundableQuantity: 0 }] } } })
    // The unit twin of the integration test: 1.18 refunded with the Admin return looks like goodwill to the clamp (G = 353 − 235),
    // and the two lines left price at 236 on a cap of 235. Line a's returned quantity keeps the clamp off.
    const admin = sale(118, { lines: returnedLines })
    const rest = all.slice(1)
    expect(priceRefund({ ...admin, request: request({ lines: rest, totalMinor: 236 }) })).toEqual(refused(cap, 236, 235))
    expect(priceRefund({ ...admin, request: request({ lines: rest, totalMinor: 235 }) })).toEqual(refused(differs, 235, 236))
  })

  it('clamp: one figure, no ping-pong', () => {
    expect(priceRefund({ ...sale(1), request: request({ lines: all, totalMinor: 353 }) })).toEqual(refused(differs, 353, 352))
    expect(priceRefund({ ...sale(1), request: request({ lines: all, totalMinor: 352 }) })).toMatchObject({ ok: true, totalMinor: 352 })
  })

  it('clamp: proportional split', () => {
    // 1.50 goodwill: 50 off each line by gross (118, 118, 117 of 353), then 8 tax and 42 net within each.
    const result = priceRefund({ ...sale(150), request: request({ lines: all, totalMinor: 203 }) })
    expect(result).toEqual({ ok: true, totalMinor: 203, lines: priced([57, 57, 56], [11, 11, 11]) })
    expect(result.ok && result.lines.reduce((sum, entry) => sum + entry.netMinor + entry.taxMinor, 0)).toBe(203)
    expect(result.ok && result.lines.every(entry => entry.netMinor >= 0 && entry.taxMinor >= 0)).toBe(true)
  })

  // n one-unit lines at 1.00 (net 84, tax 16), paid n × 100, with g goodwill refunded earlier.
  const even = (n: number, goodwill: number) => {
    const ids = Array.from({ length: n }, (_, index) => `ordli_${index}`)
    const order = { lines: ids.map(id => ({ id, quantity: 1, returnedQuantity: 0, netMinor: 84, taxMinor: 16 })), linesMoneyMinor: n * 100,
      shippingMinor: 0, paidMinor: n * 100, earlier: [goodwillRow()], outsideRefundsMinor: 0, unrecorded: [], refundableMoneyMinor: n * 100 - goodwill }
    return { order, take: ids.map(orderLineId => ({ orderLineId, quantity: 1, restock: true })) }
  }

  it('R2-split-4: the parts never overshoot O; the later lines win the ties', () => {
    // O = 2 of 400: every floor is 0 with remainder 200, so the 2 units go to the two later lines, 1 each, off the net.
    const { order, take } = even(4, 2)
    expect(priceRefund({ ...order, request: request({ lines: take, totalMinor: 398 }) })).toEqual({ ok: true, totalMinor: 398,
      lines: take.map((entry, n) => ({ ...entry, netMinor: [84, 84, 83, 83][n], taxMinor: 16 })) })
    expect(priceRefund({ ...order, request: request({ lines: take, totalMinor: 400 }) })).toEqual(refused(differs, 400, 398))
  })

  it('R2-split-sweep: n equal lines with goodwill 1..n are all accepted at what is left', () => {
    const failures: string[] = []
    for (let n = 2; n <= 8; n++) for (let goodwill = 1; goodwill <= n; goodwill++) {
      const { order, take } = even(n, goodwill)
      const totalMinor = n * 100 - goodwill
      const result = priceRefund({ ...order, request: request({ lines: take, totalMinor }) })
      const sum = result.ok ? result.lines.reduce((total, entry) => total + entry.netMinor + entry.taxMinor, 0) : NaN
      if (!result.ok || result.totalMinor !== totalMinor || sum !== totalMinor || result.lines.some(entry => entry.netMinor < 0 || entry.taxMinor < 0)) {
        failures.push(`n=${n} goodwill=${goodwill} total=${totalMinor}: ${JSON.stringify(result.ok ? { sum, lines: result.lines } : result.error)}`)
      }
    }
    expect(failures).toEqual([])
  })

  it("R2-fee: the app's 472 case: the kept 1.19 fee leaves the cap above the lines, so 353 passes with no clamp", () => {
    // Paid 4.72 = lines 3.53 + a 1.19 fee the store keeps; 0.01 goodwill refunded at a till (a row), or in Medusa Admin (no
    // row, not baselined), which is refused up front.
    const money = refundMoneyMinor(2, '4.72', [], ['1.19'])
    expect(money).toEqual({ linesMoneyMinor: 353, shippingMinor: 0, linesMoneyExactMajor: '3.53', chargeCount: 1 })
    const order = { lines, ...money, paidMinor: 472, earlier: [goodwillRow()], outsideRefundsMinor: 0, unrecorded: [], refundableMoneyMinor: 471 }
    expect(priceRefund({ ...order, request: request({ lines: all, totalMinor: 353 }) })).toEqual({ ok: true, totalMinor: 353, lines: priced([99, 99, 98]) })
    expect(priceRefund({ ...order, request: request({ lines: all, totalMinor: 352 }) })).toEqual(refused(differs, 352, 353))
    expect(priceRefund({ ...order, earlier: [], outsideRefundsMinor: 1, request: request({ lines: all, totalMinor: 353 }) })).toEqual(outside(1))
  })

  it('R3-unit: a refund made outside the till is refused before any other check; with none the clamp is unchanged', () => {
    expect(priceRefund({ ...sale(1, { outsideRefundsMinor: 1 }), request: request({ lines: all, totalMinor: 352 }) })).toEqual(outside(1))
    // Refused first: even a request that would otherwise be nothing_to_refund or quantity_exceeds.
    expect(priceRefund({ ...sale(1, { outsideRefundsMinor: 1 }), request: request({}) })).toEqual(outside(1))
    expect(priceRefund({ ...sale(1, { outsideRefundsMinor: 1 }), request: request({ lines: [{ orderLineId: 'ordli_x', quantity: 1, restock: true }], totalMinor: 1 }) })).toEqual(outside(1))
    expect(priceRefund({ ...sale(1, { outsideRefundsMinor: 0 }), request: request({ lines: all, totalMinor: 352 }) })).toEqual({ ok: true, totalMinor: 352, lines: priced([99, 98, 98]) })
  })

  const rowA = [{ commandId: 'cmd_a', totalMinor: 118 }]
  it("U-571-1: Medusa's unrecorded money no more than the till's unrecorded rows names those rows (#571)", () => {
    expect(priceRefund({ ...sale(1, { outsideRefundsMinor: 118, unrecorded: rowA }), request: request({ lines: all, totalMinor: 352 }) }))
      .toEqual(pending(118, ['cmd_a']))
  })

  it("U-571-2: one unit more than the till's unrecorded rows is still refunded_outside_till", () => {
    expect(priceRefund({ ...sale(1, { outsideRefundsMinor: 119, unrecorded: rowA }), request: request({ lines: all, totalMinor: 352 }) }))
      .toEqual(outside(119))
  })

  it('U-571-3: with nothing outside, an unrecorded row prices exactly as with none', () => {
    const priceWith = (unrecorded: PriceRefundInput['unrecorded']) =>
      priceRefund({ ...sale(1, { outsideRefundsMinor: 0, unrecorded }), request: request({ lines: all, totalMinor: 352 }) })
    expect(priceWith(rowA)).toEqual(priceWith([]))
    expect(priceWith(rowA)).toEqual({ ok: true, totalMinor: 352, lines: priced([99, 98, 98]) })
  })

  it('U-571-4: two unrecorded rows (60 and 58) cover 118 together and are named in row order', () => {
    const unrecorded = [{ commandId: 'cmd_a', totalMinor: 60 }, { commandId: 'cmd_b', totalMinor: 58 }]
    expect(priceRefund({ ...sale(1, { outsideRefundsMinor: 118, unrecorded }), request: request({ lines: all, totalMinor: 352 }) }))
      .toEqual(pending(118, ['cmd_a', 'cmd_b']))
  })
})

describe("the refundable quantity counts Medusa's returns (#565)", () => {
  const exceeds = (quantity: number, refundableQuantity: number) => ({ ok: false, error: { code: 'quantity_exceeds',
    message: 'A line asks for more than its refundable quantity, or is not on the order.', data: { lines: [{ orderLineId: 'ordli_1', quantity, refundableQuantity }] } } })
  const take = (quantity: number) => [{ orderLineId: 'ordli_1', quantity, restock: true }]
  // The till refunded one unit of three (its own return, so Medusa's returnedQuantity is at least 1).
  const tillOne = { ...base, refundableMoneyMinor: 1294,
    earlier: [{ lines: [{ orderLineId: 'ordli_1', quantity: 1, restock: true, netMinor: 333, taxMinor: 63 }], shippingMinor: 0, medusaRefundId: 'refund_1' }] }

  it('U-565-1: a quantity-1 line Medusa returned with no till refund has nothing refundable', () => {
    const one = { ...base, lines: [{ ...line, quantity: 1, returnedQuantity: 1 }] }
    expect(priceRefund({ ...one, request: request({ lines: take(1), totalMinor: 1190 }) })).toEqual(exceeds(1, 0))
  })

  it("U-565-2: the till's own return is inside Medusa's figure: max, not sum", () => {
    // already = max(1, 1) = 1, so two units are left; a sum (2) would leave one.
    expect(priceRefund({ ...tillOne, lines: [{ ...line, returnedQuantity: 1 }], request: request({ lines: take(2), totalMinor: 794 }) }))
      .toEqual({ ok: true, totalMinor: 794, lines: [{ orderLineId: 'ordli_1', quantity: 2, restock: true, netMinor: 667, taxMinor: 127 }] })
  })

  it('U-565-3: an Admin return beyond the till refund leaves one unit, priced as the third', () => {
    const lines = [{ ...line, returnedQuantity: 2 }]
    expect(priceRefund({ ...tillOne, lines, request: request({ lines: take(2), totalMinor: 794 }) })).toEqual(exceeds(2, 1))
    // already = 2: units 3..3 are 1000 − 667 and 190 − 127 (the till figure alone would price units 2..2 at 334 + 64).
    expect(priceRefund({ ...tillOne, lines, request: request({ lines: take(1), totalMinor: 396 }) }))
      .toEqual({ ok: true, totalMinor: 396, lines: [{ orderLineId: 'ordli_1', quantity: 1, restock: true, netMinor: 333, taxMinor: 63 }] })
  })

  it('U-565-4: a returned quantity above the line quantity never makes the refundable quantity negative', () => {
    expect(priceRefund({ ...base, lines: [{ ...line, returnedQuantity: 5 }], request: request({ lines: take(1), totalMinor: 396 }) })).toEqual(exceeds(1, 0))
  })
})

// #546: lines priced at 0 with no adjustment are a stock-only return; every other 0 total is still nothing_to_refund.
describe('a stock-only return (#546)', () => {
  const free = { id: 'ordli_z', quantity: 1, returnedQuantity: 0, netMinor: 0, taxMinor: 0 }
  const z = [{ orderLineId: 'ordli_z', quantity: 1, restock: true }]
  const one = [{ orderLineId: 'ordli_1', quantity: 1, restock: true }]
  const withFree = { ...base, lines: [line, free] }

  it('U-546-1: one free line, no shipping, no adjustment, total 0 is accepted with the line at 0/0', () => {
    expect(priceRefund({ ...withFree, request: request({ lines: z, totalMinor: 0 }) }))
      .toEqual({ ok: true, totalMinor: 0, lines: [{ ...z[0], netMinor: 0, taxMinor: 0 }] })
  })

  it('U-546-2: no lines, no shipping, no adjustment is still nothing_to_refund', () => {
    expect(priceRefund({ ...withFree, request: request({ totalMinor: 0 }) })).toMatchObject({ ok: false, error: { code: 'nothing_to_refund' } })
  })

  it('U-546-3: a line with money and a negative adjustment that brings the total to 0 is nothing_to_refund', () => {
    expect(priceRefund({ ...withFree, request: request({ lines: one, adjustmentMinor: -396, totalMinor: 0 }) }))
      .toMatchObject({ ok: false, error: { code: 'nothing_to_refund' } })
  })

  it('U-546-5: the free line asked at 1 is amount_mismatch at 0', () => {
    expect(priceRefund({ ...withFree, request: request({ lines: z, totalMinor: 1 }) })).toEqual({ ok: false, error: {
      code: 'amount_mismatch', message: "The refund total differs from the store's.", data: { expectedMinor: 1, serverMinor: 0 } } })
  })

  it('U-546-4: an earlier stock-only row counts as recorded for the #547 clamp; a null-id row with money still blocks it', () => {
    // The 3.53 sale plus a free line z, 0.01 goodwill recorded, then z returned stock-only (its Medusa return received).
    const lines = ['ordli_a', 'ordli_b', 'ordli_c'].map(id => ({ id, quantity: 1, returnedQuantity: 0, ...connectorSplit('1.1781', '0.1881', 2) }))
    const all = lines.map(({ id }) => ({ orderLineId: id, quantity: 1, restock: true }))
    const goodwill = { lines: [], shippingMinor: 0, medusaRefundId: 'refund_g', totalMinor: 1 }
    const stockOnly = (totalMinor?: number) => ({ lines: [{ ...z[0], netMinor: 0, taxMinor: 0 }], shippingMinor: 0, medusaRefundId: null, totalMinor })
    const sale = (earlier: PriceRefundInput['earlier'], withZ = true): Omit<PriceRefundInput, 'request'> => ({
      lines: withZ ? [...lines, { ...free, returnedQuantity: 1 }] : lines, linesMoneyMinor: 353, shippingMinor: 0, paidMinor: 353, earlier, outsideRefundsMinor: 0, unrecorded: [], refundableMoneyMinor: 352 })
    const clamped = { ok: true, totalMinor: 352, lines: all.map((entry, n) => ({ ...entry, netMinor: [99, 98, 98][n], taxMinor: 19 })) }
    // Without z the clamp takes the 0.01 off; the stock-only row of z leaves that unchanged.
    expect(priceRefund({ ...sale([goodwill], false), request: request({ lines: all, totalMinor: 352 }) })).toEqual(clamped)
    expect(priceRefund({ ...sale([goodwill, stockOnly(0)]), request: request({ lines: all, totalMinor: 352 }) })).toEqual(clamped)
    for (const totalMinor of [1, undefined]) {
      expect(priceRefund({ ...sale([goodwill, stockOnly(totalMinor)]), request: request({ lines: all, totalMinor: 352 }) }))
        .toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { expectedMinor: 352, serverMinor: 353 } } })
    }
  })
})

describe('#1407 cumulative floor cap', () => {
  const a = { id: 'A', quantity: 3, returnedQuantity: 0, netMinor: 297, taxMinor: 56, grossMajor: '3.5343' }
  const one = { orderLineId: a.id, quantity: 1, restock: true }
  const sale = { ...base, lines: [a], decimals: 2, linesMoneyMinor: 353, paidMinor: 353, shippingMinor: 0, refundableMoneyMinor: 353 }

  it.each([
    { id: 'C1', decimals: 2, item: a, totals: [117, 118, 118] },
    { id: 'C2', decimals: 2, item: { ...a, quantity: 7, netMinor: 693, taxMinor: 132, grossMajor: '8.2467' },
      totals: [117, 118, 118, 118, 118, 117, 119] },
    { id: 'C3', decimals: 2, item: { ...a, quantity: 10, netMinor: 990, taxMinor: 188, grossMajor: '11.781' },
      totals: [117, 118, 118, 118, 117, 118, 118, 118, 118, 118] },
    { id: 'C4', decimals: 2, item: { ...a, quantity: 20, netMinor: 1980, taxMinor: 376, grossMajor: '23.562' },
      totals: [117, 118, 118, 118, 117, 118, 118, 118, 118, 117, 118, 118, 118, 118, 117, 118, 118, 118, 118, 118] },
    { id: 'C5', decimals: 0, item: { ...a, taxMinor: 30, grossMajor: '326.7' }, totals: [108, 109, 110] },
    { id: 'C6', decimals: 3, item: { ...a, netMinor: 2997, taxMinor: 150, grossMajor: '3.14685' }, totals: [1048, 1049, 1050] },
    { id: 'C7', decimals: 2, item: { ...a, netMinor: 2521, taxMinor: 479, grossMajor: '30' }, totals: [1000, 1000, 1000] },
    { id: 'C10', decimals: 2, item: { ...a, grossMajor: '3.60' }, totals: [117, 118, 118] },
    // Tax included, with one minor unit off the line: 3 × 100 at 10% and 3 × 1.000 at 19%.
    { id: 'C15', decimals: 0, item: { ...a, netMinor: 272, taxMinor: 27, grossMajor: '299' }, totals: [99, 100, 100] },
    { id: 'C16', decimals: 3, item: { ...a, netMinor: 2520, taxMinor: 479, grossMajor: '2.999' }, totals: [999, 1000, 1000] },
  ])('$id refunds $item.quantity units one at a time at $decimals decimals', ({ id, decimals, item, totals }) => {
    const earlier: PriceRefundInput['earlier'] = []
    const paidMinor = item.netMinor + item.taxMinor
    let refunded = 0
    for (const totalMinor of totals) {
      const result = priceRefund({ ...sale, lines: [item], decimals, paidMinor, linesMoneyMinor: paidMinor, earlier,
        refundableMoneyMinor: paidMinor - refunded, request: request({ lines: [one], totalMinor }) })
      expect(result).toMatchObject({ ok: true, totalMinor })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
      refunded += result.totalMinor
      if (id === 'C1' && earlier.length === 2) {
        const { netMinor, taxMinor } = result.lines[0]
        expect(netMinor + taxMinor).toBe(118)
        expect(taxMinor).toBe(18)
        expect(netMinor).toBe(100)
      }
      if (id === 'C3' || id === 'C4') {
        expect(result.totalMinor).toBeGreaterThanOrEqual(1)
        const k = earlier.length
        if (k < item.quantity) {
          expect(refunded).toBeLessThanOrEqual(Math.floor(k * 11781 / 100))
          expect(100 * refunded).toBeLessThanOrEqual(100 * paidMinor - (item.quantity - k) * 11781)
        }
      }
    }
    expect(refunded).toBe(paidMinor)
  })

  it('C1 refuses the old first-unit figure of 118', () => {
    expect(priceRefund({ ...sale, request: request({ lines: [one], totalMinor: 118 }) }))
      .toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { serverMinor: 117 } } })
  })

  it('C8 refunds at least one minor unit when earlier line money already exceeds the cap', () => {
    const earlier = [{ lines: [{ ...one, netMinor: 198, taxMinor: 38 }], shippingMinor: 0, medusaRefundId: 'refund_1', totalMinor: 236 }]
    expect(priceRefund({ ...sale, earlier, refundableMoneyMinor: 353 - 236, request: request({ lines: [one], totalMinor: 1 }) }))
      .toMatchObject({ ok: true, totalMinor: 1 })
  })

  it('C9 keeps the share price when the gross is missing', () => {
    const lines = [{ id: a.id, quantity: 3, returnedQuantity: 0, netMinor: 297, taxMinor: 56 }]
    expect(priceRefund({ ...sale, lines, request: request({ lines: [one], totalMinor: 118 }) }))
      .toMatchObject({ ok: true, totalMinor: 118 })
  })

  // A = 117.81 and B = 266.43. Exact gross is 886.29 against 886 paid, so deduct 0.29 before flooring.
  // 1. floor(117.52) = 117 to A.
  // 2. floor(383.95) = 383, so 383 - 117 = 266 to B.
  // 3. floor(768.19) = 768, so 768 - 383 = 385. With weights 11781:26643, the remainders are
  //    1653 for A and 36771 for B. B takes the extra cent, giving 118 to A and 267 to B.
  // 4. The last units take 886 - 768 = 118.
  it('C11 floors across both lines and splits by largest remainder', () => {
    const b = { id: 'B', quantity: 2, returnedQuantity: 0, netMinor: 498, taxMinor: 35, grossMajor: '5.3286' }
    const other = { ...one, orderLineId: b.id }
    const earlier: PriceRefundInput['earlier'] = []
    let refundableMoneyMinor = 886
    for (const step of [{ lines: [one], totalMinor: 117 }, { lines: [other], totalMinor: 266 },
      { lines: [one, other], totalMinor: 385 }, { lines: [one], totalMinor: 118 }]) {
      const result = priceRefund({ ...sale, lines: [a, b], paidMinor: 886, linesMoneyMinor: 886, earlier,
        refundableMoneyMinor, request: request(step) })
      expect(result).toMatchObject({ ok: true, totalMinor: step.totalMinor })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      if (step.lines.length === 2) {
        expect(result.lines).toEqual([{ ...one, netMinor: 100, taxMinor: 18 }, { ...other, netMinor: 250, taxMinor: 17 }])
      }
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
      refundableMoneyMinor -= result.totalMinor
    }
  })

  it('C12 keeps per-unit shares after an Admin return with no till refund', () => {
    const { decimals, ...order } = sale
    const lines = [{ ...a, quantity: 2, netMinor: 1681, taxMinor: 319, grossMajor: '20', returnedQuantity: 1 }]
    const input = { ...order, lines, linesMoneyMinor: 2000, paidMinor: 2000, refundableMoneyMinor: 2000,
      request: request({ lines: [one], totalMinor: 999 }) }
    const uncapped = priceRefund(input)
    if (!uncapped.ok) throw new Error(JSON.stringify(uncapped.error))
    const result = priceRefund({ ...input, decimals })
    if (!result.ok) throw new Error(JSON.stringify(result.error))
    expect(result.totalMinor).toBe(uncapped.totalMinor)
    expect(result.totalMinor).toBeLessThanOrEqual(1000)
  })

  it('C13 keeps per-unit shares after an Admin return beside an earlier till refund', () => {
    const { decimals, ...order } = sale
    const earlier = [{ lines: [{ ...one, netMinor: 98, taxMinor: 19 }], shippingMinor: 0, medusaRefundId: 'refund_1', totalMinor: 117 }]
    const input = { ...order, lines: [{ ...a, returnedQuantity: 2 }], earlier, refundableMoneyMinor: 353 - 117,
      request: request({ lines: [one], totalMinor: 118 }) }
    const uncapped = priceRefund(input)
    if (!uncapped.ok) throw new Error(JSON.stringify(uncapped.error))
    expect(priceRefund({ ...input, decimals })).toMatchObject({ ok: true, totalMinor: uncapped.totalMinor })
  })

  it('C14 still applies the cap for the till’s own return', () => {
    const earlier = [{ lines: [{ ...one, netMinor: 98, taxMinor: 19 }], shippingMinor: 0, medusaRefundId: 'refund_1', totalMinor: 117 }]
    expect(priceRefund({ ...sale, lines: [{ ...a, returnedQuantity: 1 }], earlier, refundableMoneyMinor: 353 - 117,
      request: request({ lines: [one], totalMinor: 118 }) })).toMatchObject({ ok: true, totalMinor: 118 })
  })

  it('C17 floors the cumulative gross across interleaved returns at 19% and 7%', () => {
    const b = { id: 'B', quantity: 2, returnedQuantity: 0, netMinor: 298, taxMinor: 21, grossMajor: '3.1886' }
    const earlier: PriceRefundInput['earlier'] = []
    const totals = [117, 159, 118, 160, 118]
    let refunded = 0, grossHundredthsOfMinor = 0
    for (const item of [a, b, a, b, a]) {
      const totalMinor = totals[earlier.length]
      const result = priceRefund({ ...sale, lines: [a, b], paidMinor: 672, linesMoneyMinor: 672, earlier,
        refundableMoneyMinor: 672 - refunded, request: request({ lines: [{ ...one, orderLineId: item.id }], totalMinor }) })
      expect(result).toMatchObject({ ok: true, totalMinor })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
      refunded += result.totalMinor
      grossHundredthsOfMinor += item === a ? 11781 : 15943
      if (earlier.length < totals.length) expect(refunded).toBeLessThanOrEqual(Math.floor(grossHundredthsOfMinor / 100))
    }
    expect(refunded).toBe(672)
  })

  it('C18 refunds the last unit of a discounted line after flooring the first', () => {
    const lines = [{ ...a, quantity: 2, netMinor: 27, taxMinor: 5, grossMajor: '0.3213' }]
    const earlier: PriceRefundInput['earlier'] = []
    let refunded = 0
    for (const totalMinor of [15, 17]) {
      const result = priceRefund({ ...sale, lines, paidMinor: 32, linesMoneyMinor: 32, earlier,
        refundableMoneyMinor: 32 - refunded, request: request({ lines: [one], totalMinor }) })
      expect(result).toMatchObject({ ok: true, totalMinor })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
      refunded += result.totalMinor
    }
  })

  it('C19 keeps the exact gross of unreturned lines covered when the order rounds below the line sum', () => {
    const lines = [
      { ...a, quantity: 1, netMinor: 50, taxMinor: 10, grossMajor: '0.595' },
      { ...a, id: 'B', quantity: 1, netMinor: 50, taxMinor: 10, grossMajor: '0.595' },
      { ...a, id: 'C', quantity: 1, netMinor: 70, taxMinor: 13, grossMajor: '0.833' },
    ]
    const earlier: PriceRefundInput['earlier'] = []
    const totals = [59, 59, 84]
    const grossThousandthsOfMinor = [59500, 59500, 83300]
    let refunded = 0
    for (const item of lines) {
      const totalMinor = totals[earlier.length]
      const result = priceRefund({ ...sale, lines, paidMinor: 202, linesMoneyMinor: 202, earlier,
        refundableMoneyMinor: 202 - refunded, request: request({ lines: [{ ...one, orderLineId: item.id }], totalMinor }) })
      expect(result).toMatchObject({ ok: true, totalMinor })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
      refunded += result.totalMinor
      if (earlier.length < lines.length) {
        const unreturned = grossThousandthsOfMinor.slice(earlier.length).reduce((sum, gross) => sum + gross, 0)
        expect(1000 * refunded).toBeLessThanOrEqual(1000 * 202 - unreturned)
      }
    }
  })

  it('C20 uses the order payment when rounding five lines separately loses 2.45 minor units', () => {
    const lines = ['L1', 'L2', 'L3', 'L4', 'L5'].map(id =>
      ({ id, quantity: 1, returnedQuantity: 0, netMinor: 89, taxMinor: 16, grossMajor: '1.0549' }))
    const earlier: PriceRefundInput['earlier'] = []
    const totals = [105, 105, 106, 105, 106]
    let refunded = 0
    for (const item of lines) {
      const totalMinor = totals[earlier.length]
      const result = priceRefund({ ...sale, lines, paidMinor: 527, linesMoneyMinor: 527, earlier,
        refundableMoneyMinor: 527 - refunded, request: request({ lines: [{ ...one, orderLineId: item.id }], totalMinor }) })
      expect(result).toMatchObject({ ok: true, totalMinor })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
      refunded += result.totalMinor
    }
  })

  it('C21 refuses real money drift on a part refund and on the last unit of a capped order', () => {
    const lines = [{ ...a, quantity: 2, netMinor: 27, taxMinor: 5, grossMajor: '0.3213' }]
    const order = { ...sale, lines, paidMinor: 40, linesMoneyMinor: 40, refundableMoneyMinor: 40 }
    expect(priceRefund({ ...order, request: request({ lines: [one], totalMinor: -1 }) }))
      .toMatchObject({ ok: false, error: { code: 'order_state', data: { state: 'money_drift' } } })
    expect(priceRefund({ ...order, request: request({ lines: [{ ...one, quantity: 2 }], totalMinor: 40 }) }))
      .toMatchObject({ ok: false, error: { code: 'order_state', data: { state: 'money_drift' } } })
  })

  it.each([
    { id: 'C22', grossMajor: '0.03', paidMinor: 3, totals: [1, 1, 1, 0, 0, 0, 0, 0, 0, 0] },
    { id: 'C23', grossMajor: '0.049', paidMinor: 5, totals: [1, 1, 1, 1, 1, 0, 0, 0, 0, 0] },
    // C25: at 1.24 minor per unit with 0.4 excess, only step 1 needs the minimum because its floor difference is 0.
    { id: 'C25', grossMajor: '0.124', paidMinor: 12, totals: [1, 1, 1, 1, 1, 2, 1, 1, 1, 2] },
  ])('$id applies the one-minor minimum only while paid line money remains', ({ grossMajor, paidMinor, totals }) => {
    const lines = [{ ...a, quantity: 10, netMinor: paidMinor, taxMinor: 0, grossMajor }]
    const earlier: PriceRefundInput['earlier'] = []
    let refunded = 0
    for (const totalMinor of totals) {
      const result = priceRefund({ ...sale, lines, paidMinor, linesMoneyMinor: paidMinor, earlier,
        refundableMoneyMinor: paidMinor - refunded, request: request({ lines: [one], totalMinor }) })
      expect(result).toMatchObject({ ok: true, totalMinor })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
      refunded += result.totalMinor
      expect(refunded).toBeLessThanOrEqual(paidMinor)
    }
  })

  it('C24 refunds the raw floor difference without needing the minimum at unit gross of at least two minor', () => {
    for (let g = 2000; g <= 2999; g += 37) {
      const gross = 7 * g
      const grossMajor = '0.' + String(gross).padStart(5, '0')
      const paidMinor = Math.round(gross / 1000)
      const excess = Math.max(0, gross - 1000 * paidMinor)
      const lines = [{ ...a, quantity: 7, netMinor: paidMinor, taxMinor: 0, grossMajor }]
      const earlier: PriceRefundInput['earlier'] = []
      let refunded = 0
      for (let k = 1; k <= 7; k++) {
        const totalMinor = k === 7 ? paidMinor - refunded
          : Math.floor(Math.max(0, k * g - excess) / 1000) - Math.floor(Math.max(0, (k - 1) * g - excess) / 1000)
        if (k < 7) expect(totalMinor).toBeGreaterThanOrEqual(1)
        const result = priceRefund({ ...sale, lines, paidMinor, linesMoneyMinor: paidMinor, earlier,
          refundableMoneyMinor: paidMinor - refunded, request: request({ lines: [one], totalMinor }) })
        expect(result).toMatchObject({ ok: true, totalMinor })
        if (!result.ok) throw new Error(JSON.stringify(result.error))
        earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
        refunded += result.totalMinor
        expect(refunded).toBeLessThanOrEqual(paidMinor)
      }
    }
  })

  it.each([-1, 15])('C26 refuses a part refund when payment falls short of gross, even for an ask of %i', totalMinor => {
    const lines = [{ ...a, quantity: 2, netMinor: 27, taxMinor: 5, grossMajor: '0.3213' }]
    const order = { ...sale, lines, paidMinor: 20, linesMoneyMinor: 20, refundableMoneyMinor: 20 }
    expect(priceRefund({ ...order, request: request({ lines: [one], totalMinor }) }))
      .toMatchObject({ ok: false, error: { code: 'order_state', data: { state: 'money_drift' } } })
  })

  it.each([[2, 0], [1, 1], [0, 2]])('C27 prices the last four units at zero for net %i and tax %i', (netMinor, taxMinor) => {
    const lines = [{ ...a, quantity: 6, grossMajor: '1.572', netMinor, taxMinor }]
    const earlier: PriceRefundInput['earlier'] = []
    const order = { ...sale, lines, decimals: 0, paidMinor: 2, linesMoneyMinor: 2, earlier }
    for (const refundableMoneyMinor of [2, 1]) {
      const result = priceRefund({ ...order, refundableMoneyMinor, request: request({ lines: [one], totalMinor: 1 }) })
      expect(result).toMatchObject({ ok: true, totalMinor: 1 })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
    }
    const last = { ...order, refundableMoneyMinor: 0 }
    const remaining = [{ ...one, quantity: 4 }]
    expect(priceRefund({ ...last, request: request({ lines: remaining, totalMinor: 0 }) }))
      .toMatchObject({ ok: true, totalMinor: 0, lines: [{ netMinor: 0, taxMinor: 0 }] })
    expect(priceRefund({ ...last, request: request({ lines: remaining, totalMinor: -9 }) }))
      .toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { serverMinor: 0 } } })
  })

  it.each([
    { id: 'C28', money: { linesMoneyExactMajor: '11.7773' }, totals: [117, 118, 118, 117, 118, 118, 118, 118, 117, 119] },
    { id: 'C28b', money: {}, totals: [117, 118, 118, 118] },
  ])('$id prices one unit at a time with exact shipping when available', ({ money, totals }) => {
    const lines = [{ ...a, quantity: 10, netMinor: 990, taxMinor: 188, grossMajor: '11.781' }]
    const earlier: PriceRefundInput['earlier'] = []
    const order = { ...sale, lines, earlier, paidMinor: 1574, shippingMinor: 396, linesMoneyMinor: 1178, ...money }
    let refundableMoneyMinor = order.paidMinor
    for (const totalMinor of totals) {
      const quote = priceRefund({ ...order, refundableMoneyMinor, request: request({ lines: [one], totalMinor: -1 }) })
      expect(quote).toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { serverMinor: totalMinor } } })
      const result = priceRefund({ ...order, refundableMoneyMinor, request: request({ lines: [one], totalMinor }) })
      expect(result).toMatchObject({ ok: true, totalMinor })
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
      refundableMoneyMinor -= result.totalMinor
    }
  })

  const shipping = ['3.9627', '3.9627', '3.9627', '3.9627']
  const fees = ['1.2138', '1.2138', '1.2138']
  const chargedSale = { ...sale, lines: [{ ...a, quantity: 2, netMinor: 400, taxMinor: 76, grossMajor: '4.76' }],
    paidMinor: 2423, refundableMoneyMinor: 2423, ...refundMoneyMinor(2, '24.23', shipping, fees) }

  it('C29 allows rounding drift from four shipping items and three fees on a part refund', () => {
    expect(chargedSale.chargeCount).toBe(7)
    expect(priceRefund({ ...chargedSale, request: request({ lines: [one], totalMinor: -1 }) }))
      .toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { serverMinor: 235 } } })
    expect(priceRefund({ ...chargedSale, request: request({ lines: [one], totalMinor: 235 }) }))
      .toMatchObject({ ok: true, totalMinor: 235 })
    expect(priceRefund({ ...chargedSale, request: request({ lines: [{ ...one, quantity: 2 }], totalMinor: 476 }) }))
      .toMatchObject({ ok: true, totalMinor: 476 })
  })

  it('C29b allows no charge drift when chargeCount is absent', () => {
    const { chargeCount, ...order } = chargedSale
    expect(priceRefund({ ...order, request: request({ lines: [one], totalMinor: -1 }) }))
      .toMatchObject({ ok: false, error: { code: 'order_state', data: { state: 'money_drift' } } })
  })

  it('C29c refuses drift of 6.22 minor when seven charges allow 5.5 minor in total', () => {
    const order = { ...chargedSale, paidMinor: 2419, refundableMoneyMinor: 2419, ...refundMoneyMinor(2, '24.19', shipping, fees) }
    expect(priceRefund({ ...order, request: request({ lines: [one], totalMinor: -1 }) }))
      .toMatchObject({ ok: false, error: { code: 'order_state', data: { state: 'money_drift' } } })
  })
})

describe('a product added to a till sale in Medusa Admin (#2227)', () => {
  const sold = { id: 'sold', quantity: 3, returnedQuantity: 0, netMinor: 2521, taxMinor: 479, grossMajor: '30' }
  const unmarked = { id: 'added', quantity: 1, returnedQuantity: 0, netMinor: 1000, taxMinor: 190, grossMajor: '11.9' }
  const added = { ...unmarked, addedLater: true }
  const sale = { ...base, decimals: 2, lines: [sold, added], linesMoneyMinor: 3000, paidMinor: 3000, shippingMinor: 0, refundableMoneyMinor: 3000 }
  const take = (id: string, quantity = 1) => ({ orderLineId: id, quantity, restock: true })
  const price = (order: Omit<PriceRefundInput, 'request'>, lines: ReturnType<typeof take>[], totalMinor: number, shippingMinor = 0) =>
    priceRefund({ ...order, request: request({ lines, totalMinor, shippingMinor }) })
  const priced = (line: ReturnType<typeof take>, netMinor: number, taxMinor: number, totalMinor = netMinor + taxMinor) =>
    ({ ok: true, lines: [{ ...line, netMinor, taxMinor }], totalMinor })
  const refused = (message: string, data: object) => ({ ok: false, error: { code: 'order_state', message, data } })
  const drift = refused("The order's money and its lines differ by more than rounding; an admin must look at this order.", { state: 'money_drift' })
  const inAdmin = refused('This product was added in Medusa Admin. Refund it there.', { reason: 'product_added_later' })
  const soldLinesOnly = true
  /** Refunds the units of a line one at a time, each on top of the ones before; answers the totals. */
  function oneByOne(order: Omit<PriceRefundInput, 'request'>, id: string, totals: number[]) {
    const earlier: PriceRefundInput['earlier'] = []
    let left = order.refundableMoneyMinor!
    const answers = totals.map(totalMinor => {
      const result = price({ ...order, earlier, refundableMoneyMinor: left }, [take(id)], totalMinor)
      if (!result.ok) throw new Error(JSON.stringify(result.error))
      earlier.push({ lines: result.lines, shippingMinor: 0, medusaRefundId: 'refund_' + earlier.length, totalMinor: result.totalMinor })
      left -= result.totalMinor
      return result
    })
    expect(price({ ...order, earlier, refundableMoneyMinor: left }, [take(id)], 1)).toMatchObject({ ok: false, error: { code: 'quantity_exceeds' } })
    return { answers, left }
  }

  it('U1, U2: refunds one sold unit, or all three', () => {
    expect(price(sale, [take('sold')], 1000)).toEqual({ ...priced(take('sold'), 840, 160), soldLinesOnly })
    expect(price(sale, [take('sold', 3)], 3000)).toEqual({ ...priced(take('sold', 3), 2521, 479), soldLinesOnly })
  })

  it('U3: the last sold unit takes what is left of the sale', () => {
    const { answers, left } = oneByOne(sale, 'sold', [1000, 1000, 1000])
    expect(answers[2]).toEqual({ ...priced(take('sold'), 840, 160), soldLinesOnly })
    expect(left).toBe(0)
  })

  it('U4, U5: refuses the added product, alone or beside a sold unit', () => {
    expect(price(sale, [take('added')], 1190)).toEqual(inAdmin)
    expect(price(sale, [take('sold'), take('added')], 2190)).toEqual(inAdmin)
  })

  it('U6: money that does not fit the sold lines either is drift', () => {
    const short = { ...sale, linesMoneyMinor: 2500, paidMinor: 2500, refundableMoneyMinor: 2500 }
    expect(price(short, [take('sold')], 1000)).toEqual({ ...drift, soldLinesOnly })
  })

  it('U7: the cumulative floor gives the same amounts as without the added product', () => {
    const cheap = { id: 'sold', quantity: 3, returnedQuantity: 0, netMinor: 297, taxMinor: 56, grossMajor: '3.5343' }
    const order = { ...sale, linesMoneyMinor: 353, paidMinor: 353, refundableMoneyMinor: 353 }
    const [withAdded, without] = [[cheap, added], [cheap]].map(lines => oneByOne({ ...order, lines }, 'sold', [117, 118, 118]))
    expect(withAdded).toEqual({ left: 0, answers: without.answers.map(answer => ({ ...answer, soldLinesOnly })) })
  })

  it('U8, U9: an added product the money fits is priced as without the mark', () => {
    const free = { netMinor: 0, taxMinor: 0, grossMajor: '0' }, swapped = { netMinor: 840, taxMinor: 160, grossMajor: '10' }
    const two = { ...sold, quantity: 2, netMinor: 1681, taxMinor: 319, grossMajor: '20' }
    for (const line of [added, unmarked]) {
      const gift = { ...sale, lines: [sold, { ...line, ...free }] }, swap = { ...sale, lines: [two, { ...line, ...swapped }] }
      expect(price(gift, [take('sold')], 1000)).toEqual(priced(take('sold'), 840, 160))
      expect(price(gift, [take('added')], 0)).toEqual(priced(take('added'), 0, 0))
      expect(price(swap, [take('sold')], 1000)).toEqual(priced(take('sold'), 840, 160))
      expect(price(swap, [take('added')], 1000)).toEqual(priced(take('added'), 840, 160))
    }
  })

  it('U10: sold shipping goes back with a sold unit', () => {
    const order = { ...sale, shippingMinor: 500, chargeCount: 2, paidMinor: 3600, refundableMoneyMinor: 3600 }
    expect(price(order, [take('sold')], 1500, 500)).toEqual({ ...priced(take('sold'), 840, 160, 1500), soldLinesOnly })
  })

  it('U12: a refusal other than drift is final', () => {
    expect(price(sale, [take('sold', 4)], 4000)).toEqual({ ok: false, error: expect.objectContaining({ code: 'quantity_exceeds' }) })
  })

  it('U11: without the mark (a web order, an exchange) the refusal stays', () => {
    expect(price({ ...sale, lines: [sold, unmarked] }, [take('sold')], 1000)).toEqual(drift)
  })

  const returned = { ...sold, returnedQuantity: 1 }

  it('U13: after a return outside the till the money check still finds the added product', () => {
    const order = { ...sale, lines: [returned, added] }
    expect(price(order, [take('sold')], 1000)).toEqual({ ...priced(take('sold'), 841, 159), soldLinesOnly })
    expect(price(order, [take('added')], 1190)).toEqual(inAdmin)
    expect(price(order, [take('sold'), take('added')], 2190)).toEqual(inAdmin)
    // Without an addition there is no such check.
    expect(price({ ...order, lines: [returned, unmarked] }, [take('sold')], 1000)).toEqual(priced(take('sold'), 841, 159))
  })

  it('U14: after a return outside the till another sold product keeps its price beside an added one', () => {
    const order = { ...sale, lines: [returned, { ...sold, id: 'other' }, added], linesMoneyMinor: 6000, paidMinor: 6000, refundableMoneyMinor: 6000 }
    expect(price(order, [take('other')], 1000)).toMatchObject(priced(take('other'), 840, 160))
  })

  it('U15: after a return outside the till a product swapped for one of the same price keeps its price', () => {
    const order = { ...sale, lines: [returned, { ...added, netMinor: 840, taxMinor: 160, grossMajor: '10' }], linesMoneyMinor: 4000, paidMinor: 4000, refundableMoneyMinor: 4000 }
    expect(price(order, [take('sold')], 1000)).toEqual(priced(take('sold'), 841, 159))
  })

  describe('a sold quantity was changed too, and all of it is paid (#2252)', () => {
    const four = { ...sold, quantity: 4, netMinor: 3361, taxMinor: 639, grossMajor: '40' }
    const two = { ...sold, quantity: 2, netMinor: 1681, taxMinor: 319, grossMajor: '20' }
    const back = { ...added, returnedQuantity: 1, netMinor: 1008, taxMinor: 192, grossMajor: '12' }
    const changed = (...lines: PriceRefundInput['lines']) => ({ ...sale, lines, linesMoneyExactMajor: '30', paidLater: true })
    /** The same order without a mark on a line. */
    const plain = (order: ReturnType<typeof changed>) => ({ ...order, lines: order.lines.map(({ addedLater: _, ...line }) => line) })

    // A product taken off the order has no line any more, and what Admin paid back for the added one is not the sale's money.
    it.each([
      ['C1, C2: raised', four, 840, 160], ['C3: lowered', two, 841, 160], ['C4: another product removed', { ...two, id: 'a' }, 841, 160],
    ])('%s, and the added product came back: priced as without the mark', (_name, line, netMinor, taxMinor) => {
      const order = changed(line, back), answer = price(order, [take(line.id)], netMinor + taxMinor)
      expect(answer).toEqual(priced(take(line.id), netMinor, taxMinor))
      expect(answer).toEqual(price(plain(order), [take(line.id)], netMinor + taxMinor))
    })

    it('C5: the added product did not come back', () => {
      const order = changed(four, { ...back, returnedQuantity: 0 })
      expect(price(order, [take('sold')], 1000)).toEqual({ ...drift, soldLinesOnly })
      expect(price(order, [take('added')], 1200)).toEqual(inAdmin)
    })

    it('C6: an untouched quantity is priced over the sold lines', () => {
      expect(price(changed(sold, back), [take('sold')], 1000)).toEqual({ ...priced(take('sold'), 840, 160), soldLinesOnly })
      // A refusal over the sold lines stands too: it isn't asked again over all lines.
      expect(price(changed(sold, back), [take('sold')], 999)).toMatchObject({
        ok: false, error: { code: 'amount_mismatch', data: { expectedMinor: 999, serverMinor: 1000 } }, soldLinesOnly })
    })

    it('C1: after an earlier till refund, and for all units at once, the answer is the one without the mark', () => {
      const order = changed(four, back), first = { lines: [{ ...take('sold'), netMinor: 840, taxMinor: 160 }], shippingMinor: 0, medusaRefundId: 'refund_1', totalMinor: 1000 }
      const second = { ...order, earlier: [first], refundableMoneyMinor: 2000, lines: [{ ...four, returnedQuantity: 1 }, back] }
      expect(price(second, [take('sold')], 1001)).toEqual(priced(take('sold'), 841, 160))
      expect(price(second, [take('sold')], 1001)).toEqual(price(plain(second), [take('sold')], 1001))
      const all = price(order, [take('sold', 4)], 4000)
      expect(all).toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { expectedMinor: 4000, serverMinor: 3000 } } })
      expect(all).toEqual(price(plain(order), [take('sold', 4)], 4000))
    })
  })

  describe('something added is not paid (#2252)', () => {
    const notPaid = refused("Something added to this order in Medusa Admin isn't paid yet. Settle that in Medusa Admin first, then refund here.", { reason: 'added_not_paid' })
    const product = { ...sale, lines: [sold, unmarked], addedUnpaid: { product: true, shipping: false, raised: false } }
    const shipping = { ...sale, lines: [sold], shippingAddedLater: true, addedUnpaid: { product: false, shipping: true, raised: false } }
    const raised = { ...sale, lines: [sold], addedUnpaid: { product: false, shipping: false, raised: true } }
    const four = { ...sold, quantity: 4, netMinor: 3361, taxMinor: 639, grossMajor: '40' }

    it('Q18: an unpaid increase stops a refund that would pay for goods', () => {
      expect(price(raised, [take('sold')], 1000)).toEqual(notPaid)
    })

    it('Q19: an unpaid increase alone keeps the advice to have an admin check the order', () => {
      expect(price({ ...raised, lines: [four] }, [take('sold')], 1000)).toEqual(drift)
    })

    it('Q20: with an unpaid product as well the till asks for payment first', () => {
      const order = { ...raised, lines: [four, unmarked], addedUnpaid: { ...raised.addedUnpaid, product: true } }
      expect(price(order, [take('sold')], 1000)).toEqual(notPaid)
    })

    it('Q27: with unpaid shipping as well the till asks for payment first', () => {
      const order = { ...raised, lines: [four], addedUnpaid: { ...raised.addedUnpaid, shipping: true } }
      expect(price(order, [take('sold')], 1000)).toEqual(notPaid)
    })

    it('Q21: an unpaid increase still allows shipping or an extra amount alone', () => {
      for (const part of [{ shippingMinor: 100 }, { adjustmentMinor: 100 }]) {
        const order = { ...raised, shippingMinor: 100, request: request({ ...part, totalMinor: 100 }) }
        expect(priceRefund(order)).toEqual({ ok: true, lines: [], totalMinor: 100 })
        expect(priceRefund(order)).toEqual(priceRefund({ ...order, addedUnpaid: undefined }))
      }
    })

    it('Q22: an unpaid increase still allows goods back for zero', () => {
      const free = { ...unmarked, netMinor: 0, taxMinor: 0, grossMajor: '0' }
      const order = { ...raised, lines: [sold, free] }
      expect(price(order, [take('added')], 0)).toEqual(priced(take('added'), 0, 0))
      expect(price(order, [take('added')], 0)).toEqual(price({ ...order, addedUnpaid: undefined }, [take('added')], 0))
    })

    it('Q23: the till still says when too many units were requested', () => {
      expect(price(raised, [take('sold', 4)], 4000)).toMatchObject({ ok: false, error: { code: 'quantity_exceeds' } })
    })

    it('U16: an added product stops the refund, also after a return outside the till', () => {
      for (const lines of [[sold, unmarked], [returned, unmarked]]) {
        expect(price({ ...product, lines }, [take('sold')], 1000)).toEqual(notPaid)
        expect(price({ ...product, lines }, [take('added')], 1190)).toEqual(notPaid)
      }
    })

    it('U17: an added product of 2 cents is inside the tolerance', () => {
      const lines = [sold, { ...unmarked, netMinor: 2, taxMinor: 0, grossMajor: '0.02' }]
      expect(price({ ...product, lines }, [take('sold')], 998)).toEqual(priced(take('sold'), 838, 160))
    })

    it('U18: added shipping stops a refund that gives money back for goods', () => {
      expect(price(shipping, [take('sold')], 1000)).toEqual(notPaid)
      expect(price(shipping, [take('sold', 3)], 3000)).toEqual(notPaid)
      expect(priceRefund({ ...shipping, request: request({ adjustmentMinor: 100, totalMinor: 100 }) })).toEqual({ ok: true, lines: [], totalMinor: 100 })
      const free = { ...unmarked, netMinor: 0, taxMinor: 0, grossMajor: '0' }
      expect(price({ ...shipping, lines: [sold, free] }, [take('added')], 0)).toEqual(priced(take('added'), 0, 0))
    })

    it('U19: every other refusal comes first', () => {
      expect(price(shipping, [take('sold', 4)], 4000)).toMatchObject({ ok: false, error: { code: 'quantity_exceeds' } })
      expect(price({ ...shipping, outsideRefundsMinor: 1 }, [take('sold')], 1000)).toMatchObject({ ok: false, error: { data: { reason: 'refunded_outside_till' } } })
      expect(price(shipping, [take('sold')], 999)).toMatchObject({ ok: false, error: { code: 'amount_mismatch', data: { serverMinor: 1000 } } })
      // Without an added product nothing is compared after a return outside the till, so the wrong total is what stops it.
      expect(price({ ...shipping, lines: [returned, unmarked] }, [take('sold')], 999)).toMatchObject({ ok: false, error: { code: 'amount_mismatch' } })
    })
  })
})
