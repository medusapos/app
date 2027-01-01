import { roundingOnly } from '../rounding-only'

type Sale = Parameters<typeof roundingOnly>[0]

function sale(decimals = 2): Sale {
  const major = (minor: number) => `${minor}e-${decimals}`
  return {
    decimals, tillId: 'till', firstItems: ['A', 'B'].map(item_id => ({ item_id, version: 1 })),
    sold: [{ id: 'A', quantity: '3', unit_price: major(508) }, { id: 'B', quantity: '1', unit_price: major(508) }],
    items: ['A', 'B'].map(id => ({ id, price: major(508), requested: 0, discount: false })),
    lines: [{ id: 'A', quantity: 4, grossMajor: major(2174.24), returnedQuantity: 1 },
      { id: 'B', quantity: 1, grossMajor: major(543.56), returnedQuantity: 1 }],
    shipping: [], credit: false, failed: false, unbooked: 0, uncapturedMinor: 0, cashRoundings: [],
    salePayments: [{ id: 'cash' }], payments: [{ id: 'cash', amount: major(2174), captures: [major(2174)], refunds: [major(544)] }],
    refunds: [{ status: 'applied', stripe_mismatch_at: null, medusa_refunds: [], refunds: [], cash_rounding_minor: '0',
      adjustment_minor: '0', shipping_minor: '0', total_minor: '544', lines: [{ orderLineId: 'A', quantity: 1 }] }],
  }
}

describe('#2311 the till compares the goods at their sold prices', () => {
  it.each([0, 2, 3])('accepts goods of equal value with %d currency decimals', decimals => {
    expect(roundingOnly(sale(decimals))?.toString()).toBe('0')
  })

  it.each<[string, (order: Sale) => void]>([
    ['an order from another channel', s => { delete s.tillId }],
    ['an exchange or claim, even if cancelled', s => { s.firstItems = [] }],
    ['a missing product', s => { s.sold.push({ id: 'C', quantity: '1', unit_price: '0' }) }],
    ['a lower quantity', s => {
      s.sold[0].quantity = '5'
      s.payments[0].amount = s.payments[0].captures[0] = '32.61'
      s.refunds[0].adjustment_minor = 1088
      s.refunds[0].total_minor = 1632
      s.payments[0].refunds = ['16.32']
    }],
    ['a changed price', s => { s.sold[0].unit_price = '5.08001' }],
    ['a discounted product', s => { s.items[0].discount = true }],
    ['a discounted fee', s => { s.items.push({ id: 'fee', requested: 0, discount: true, fee: '0' }) }],
    ['a return still requested', s => { s.items[0].requested = 1 }],
    ['fewer units back than refunded', s => { s.lines[0].returnedQuantity = 0 }],
    ['a credit even for zero', s => { s.credit = true }],
    ['another payment even if cancelled', s => { s.payments.push({ id: 'other', amount: '0', captures: [], refunds: [] }) }],
    ['a short capture', s => { s.payments[0].captures = ['21.7399'] }],
    ['a card amount still to capture', s => { s.uncapturedMinor = 1 }],
    ['a failed reader capture', s => { s.failed = true }],
    ['cash rounding at the sale', s => { s.cashRoundings.push({ minor: -1 }) }],
    ['cash rounding at a refund', s => { s.refunds[0].cash_rounding_minor = '1' }],
    ['a refund waiting for an admin', s => { s.refunds[0].status = 'needs_admin' }],
    ['a refund in progress', s => { s.refunds[0].status = 'in_progress' }],
    ['a Stripe mismatch', s => { s.refunds[0].stripe_mismatch_at = new Date(0) }],
    ['a failed payment refund', s => { s.refunds[0].medusa_refunds.push({ failedAt: '2026-01-01' }) }],
    ['a failed tender refund', s => { s.refunds[0].refunds.push({ failedAt: '2026-01-01' }) }],
    ['different refund totals', s => { s.payments[0].refunds = ['5.4401'] }],
    ['a refund still to book', s => { s.unbooked = '0.001' }],
    ['shipping for a return', s => { s.shipping.push({ total: '0', first: 2, ofReturn: true }) }],
    ['a sale more than half a cent out', s => { s.payments[0].amount = s.payments[0].captures[0] = '21.7475' }],
    ['a difference of minus one and a half cents', s => {
      s.lines[1].grossMajor = '5.4506'
      s.payments[0].amount = s.payments[0].captures[0] = '21.76'
    }],
  ])('keeps the usual decision for %s', (_name, change) => {
    const order = sale()
    change(order)
    expect(roundingOnly(order)).toBeNull()
  })

  it.each(['unit price', 'exact gross'])('keeps the usual decision when the added product lacks its %s', missing => {
    const s = sale()
    s.firstItems.push({ item_id: 'C', version: 2 })
    s.items.push({ id: 'C', requested: 0, discount: false, price: missing === 'unit price' ? undefined : '0' })
    s.lines.push({ id: 'C', quantity: 1, returnedQuantity: 0, grossMajor: missing === 'exact gross' ? undefined : '0' })
    expect(roundingOnly(s)).toBeNull()
  })

  it('counts the original delivery and fee and accepts exactly half a cent of rounding', () => {
    const s = sale()
    s.shipping.push({ total: '4', first: 1, ofReturn: false })
    s.items.push({ id: 'fee', fee: '0.1026', discount: false, requested: 0 })
    s.salePayments.push({ id: 'card' })
    s.payments.push({ id: 'card', amount: '4.11', captures: ['4', '0.11'], refunds: [] })
    expect(roundingOnly(s)?.toString()).toBe('0')
  })

  it.each(['product', 'delivery', 'extra refund', 'delivery refund'])('counts the last cent for the %s', kind => {
    const s = sale(), less = kind === 'product'
    s.sold[0].unit_price = s.items[0].price = '10'
    s.sold[1].unit_price = s.items[1].price = s.lines[1].grossMajor = less ? '9.99' : '10'
    s.lines[0].grossMajor = '40'
    s.payments[0].amount = s.payments[0].captures[0] = less ? '39.99' : '40'
    if (kind === 'delivery') s.shipping.push({ total: '0.01', first: 2, ofReturn: false })
    if (kind.endsWith('refund')) {
      s.refunds[0][kind === 'extra refund' ? 'adjustment_minor' : 'shipping_minor'] = '1'
      s.refunds[0].total_minor = '1001'
      s.payments[0].refunds = ['10.01']
    } else {
      s.refunds = []
      s.payments[0].refunds = []
      s.lines[0].returnedQuantity = 0
    }
    expect(roundingOnly(s)?.toString()).toBe('1')
  })

  it.each(['product', 'delivery'])('accepts an added %s covered by the returned goods', kind => {
    const s = sale()
    s.lines[0] = { ...s.lines[0], quantity: 3, grossMajor: '16.3068' }
    if (kind === 'delivery') s.shipping.push({ total: '5.4356', first: 2, ofReturn: false })
    else {
      s.firstItems.push({ item_id: 'C', version: 2 })
      s.items.push({ ...s.items[1], id: 'C' })
      s.lines.push({ ...s.lines[1], id: 'C', returnedQuantity: 0 })
    }
    expect(roundingOnly(s)?.toString()).toBe('0')
  })

  it('keeps the refusal when two price changes cancel each other out', () => {
    const s = sale(), ids = ['A', 'B', 'C', 'D']
    s.firstItems = ids.map(item_id => ({ item_id, version: 1 }))
    s.sold = ids.map(id => ({ id, quantity: '1', unit_price: '10' }))
    s.items = ids.map((id, i) => ({ id, price: ['9.99', '10', '10', '10.01'][i], requested: 0, discount: false }))
    s.lines = ids.map((id, i) => ({ id, quantity: i === 2 ? 2 : 1, grossMajor: i === 2 ? '20' : s.items[i].price, returnedQuantity: i < 2 ? 1 : 0 }))
    s.payments[0] = { id: 'cash', amount: '40', captures: ['40'], refunds: ['10'] }
    s.refunds[0].total_minor = 1000
    expect(roundingOnly(s)).toBeNull()
  })

  it('counts both products in a single refund', () => {
    const s = sale()
    s.sold[0].quantity = '6'
    s.lines[0] = { ...s.lines[0], quantity: 7, grossMajor: '38.0492' }
    s.firstItems.push({ item_id: 'C', version: 1 })
    s.sold.push({ ...s.sold[1], id: 'C' })
    s.items.push({ ...s.items[1], id: 'C' })
    s.lines.push({ ...s.lines[1], id: 'C' })
    s.refunds[0].lines.push({ orderLineId: 'C', quantity: 1 })
    s.refunds[0].total_minor = '1088'
    s.payments[0] = { id: 'cash', amount: '43.48', captures: ['43.48'], refunds: ['10.88'] }
    expect(roundingOnly(s)?.toString()).toBe('0')
  })
})
