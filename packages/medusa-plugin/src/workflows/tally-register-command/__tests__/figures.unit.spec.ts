import { deriveRejected, deriveSessionFigures, deriveVariance } from '../figures'

const workedExample: Parameters<typeof deriveSessionFigures>[0] = {
  countedFloatMinor: 10000,
  orders: [{ payments: [{ method: 'cash', amountMinor: 3256, ...{ tenderedMinor: 4000, changeMinor: 744 } }] }],
  movements: [
    { id: 'in', type: 'paid_in', amountMinor: 2000, voids: null },
    { id: 'out', type: 'paid_out', amountMinor: 500, voids: null },
    { id: 'voided-out', type: 'paid_out', amountMinor: 700, voids: null },
    { id: 'void', type: 'void', amountMinor: 700, voids: 'voided-out' },
  ],
}

describe('rejected sales', () => {
  it('counts orders and sums their payments per method, skipping malformed rows', () => {
    const orders = [{ payments: null }, { payments: {} }, { payments: [
      null, { amountMinor: 500 }, { method: '', amountMinor: 500 }, { method: 1, amountMinor: 500 },
      { method: 'cash', amountMinor: '500' }, { method: 'cash', amountMinor: 1.5 },
      { method: 'cash', amountMinor: Number.MAX_SAFE_INTEGER + 1 },
      { method: 'cash', amountMinor: NaN }, { method: 'cash', amountMinor: Infinity },
      { method: 'cash', amountMinor: 500 }, { method: 'external', amountMinor: 1500 },
      { method: 'constructor', amountMinor: 200 },
    ] }, { payments: [
      { method: 'cash', amountMinor: 300 }, { method: 'constructor', amountMinor: 100 },
    ] }] as unknown as Parameters<typeof deriveRejected>[0]
    const rejected = deriveRejected(orders)
    expect(rejected).toEqual({ count: 4, byMethod: { cash: 800, external: 1500, constructor: 300 } })
    expect(Object.getPrototypeOf(rejected.byMethod)).toBe(Object.prototype)
  })

  it('is zero with an empty byMethod for no orders', () => {
    expect(deriveRejected([])).toEqual({ count: 0, byMethod: {} })
  })
})

describe('session figures', () => {
  it('malformed payments are skipped and never throw', () => {
    const orders = [{ payments: null }, { payments: {} }, { payments: [
      null, { amountMinor: 500 }, { method: '', amountMinor: 500 }, { method: 1, amountMinor: 500 },
      { method: 'cash', amountMinor: '500' }, { method: 'cash', amountMinor: 1.5 },
      { method: 'cash', amountMinor: Number.MAX_SAFE_INTEGER + 1 },
      { method: 'cash', amountMinor: NaN }, { method: 'cash', amountMinor: Infinity },
      { method: 'cash', amountMinor: 500 }, { method: 'external', amountMinor: 1500 },
    ] }] as unknown as typeof workedExample.orders
    expect(deriveSessionFigures({ countedFloatMinor: 100, orders, movements: [] }))
      .toEqual({ expected: { cash: 600, external: 1500 }, salesCount: 3 })
  })

  it('a method named constructor is an ordinary key', () => {
    const figures = deriveSessionFigures({ countedFloatMinor: 100, movements: [], orders: [{ payments: [
      { method: 'constructor', amountMinor: 500 }, { method: 'constructor', amountMinor: 200 },
      { method: 'toString', amountMinor: 300 }, { method: '__proto__', amountMinor: 400 },
    ] }] })
    expect(figures.expected).toEqual({ cash: 100, constructor: 700, toString: 300, ['__proto__']: 400 })
    expect(Object.keys(figures.expected)).toEqual(['cash', 'constructor', 'toString', '__proto__'])
    expect(Object.getPrototypeOf(figures.expected)).toBe(Object.prototype)
  })

  it('matches the worked example using the v3 cash amount net of change', () => {
    const figures = deriveSessionFigures(workedExample)
    expect(figures).toEqual({ expected: { cash: 14756 }, salesCount: 1 })
    expect(deriveVariance({ cash: 14700 }, figures.expected)).toEqual({ cash: -56 })
  })

  it('adds a second external order and keeps variance over counted keys only', () => {
    const figures = deriveSessionFigures({ ...workedExample, orders: [
      ...workedExample.orders, { payments: [{ method: 'external', amountMinor: 1500 }] },
    ] })
    expect(figures).toEqual({ expected: { cash: 14756, external: 1500 }, salesCount: 2 })
    expect(Object.keys(figures.expected)).toEqual(['cash', 'external'])
    expect(deriveVariance({ cash: 14700 }, figures.expected)).toEqual({ cash: -56 })
  })

  it('counts an external payment with methodId cash under external only', () => {
    const payments = [{ method: 'external', methodId: 'cash', amountMinor: 1500 }]
    expect(deriveSessionFigures({ countedFloatMinor: 0, orders: [{ payments }], movements: [] }))
      .toEqual({ expected: { cash: 0, external: 1500 }, salesCount: 1 })
  })

  it('keeps cash present for a zero float with no orders', () => {
    expect(deriveSessionFigures({ countedFloatMinor: 0, orders: [], movements: [] }))
      .toEqual({ expected: { cash: 0 }, salesCount: 0 })
  })

  it('excludes a void target even when the void comes first', () => {
    expect(deriveSessionFigures({ countedFloatMinor: 0, orders: [], movements: [
      { id: 'void', type: 'void', amountMinor: 500, voids: 'in' },
      { id: 'in', type: 'paid_in', amountMinor: 500, voids: null },
    ] })).toEqual({ expected: { cash: 0 }, salesCount: 0 })
  })

  it('adds nothing for no_sale', () => {
    expect(deriveSessionFigures({ countedFloatMinor: 100, orders: [], movements: [
      { id: 'no-sale', type: 'no_sale', amountMinor: 0, voids: null },
    ] })).toEqual({ expected: { cash: 100 }, salesCount: 0 })
  })

  it('counts orders rather than payments and uses zero for an unreceived counted method', () => {
    const figures = deriveSessionFigures({ countedFloatMinor: 0, movements: [], orders: [{ payments: [
      { method: 'external', amountMinor: 1500 }, { method: 'cash', amountMinor: 500 },
    ] }] })
    expect(figures).toEqual({ expected: { cash: 500, external: 1500 }, salesCount: 1 })
    expect(Object.keys(figures.expected)).toEqual(['cash', 'external'])
    expect(deriveVariance({ cash: 500, other: 100 }, figures.expected)).toEqual({ cash: 0, other: 100 })
  })
})

describe('session figures with refunds (ADR-080 decision 6)', () => {
  it('F1: refunds lower expected per method and return refundsTotalMinor; without refunds the result is unchanged', () => {
    const without = deriveSessionFigures(workedExample)
    expect(without).toStrictEqual({ expected: { cash: 14756 }, salesCount: 1 })
    expect('refundsTotalMinor' in without).toBe(false)
    const figures = deriveSessionFigures({ ...workedExample, refunds: [
      { byMethod: { cash: 1000, external: 2000 } }, { byMethod: { cash: 256 } },
    ] })
    expect(figures).toStrictEqual({ expected: { cash: 13500, external: -2000 }, salesCount: 1, refundsTotalMinor: 3256 })
    expect(deriveSessionFigures({ ...workedExample, refunds: [] }))
      .toStrictEqual({ expected: { cash: 14756 }, salesCount: 1, refundsTotalMinor: 0 })
  })
})
