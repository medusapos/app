import { roundingOnly } from '../rounding-only'

type Sale = Parameters<typeof roundingOnly>[0]

function sale(decimals = 2): Sale {
  const major = (minor: number) => `${minor}e-${decimals}`
  return {
    decimals, tillId: 'till', firstItems: ['A', 'B'].map(item_id => ({ item_id, version: 1 })),
    versions: [{ id: 'A', version: 1, quantity: '3', unit_price: major(508), back: '0' }, { id: 'B', version: 1, quantity: '1', unit_price: major(508), back: '0' }],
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
    ['a missing product', s => { s.versions.push({ ...s.versions[1], id: 'C', unit_price: '0' }) }],
    ['a lower quantity', s => {
      s.versions[0].quantity = '5'
      s.payments[0].amount = s.payments[0].captures[0] = '32.61'
      s.refunds[0].adjustment_minor = 1088
      s.refunds[0].total_minor = 1632
      s.payments[0].refunds = ['16.32']
    }],
    ['a changed price without the versions in between', s => { s.versions[0].unit_price = '5.08001' }],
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
    s.versions[0].unit_price = s.items[0].price = '10'
    s.versions[1].unit_price = s.items[1].price = s.lines[1].grossMajor = less ? '9.99' : '10'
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

  // One cent of D is open. The raise and the cut don't hide it: A came back before its price was cut, so the cut gives nothing.
  it('counts the cent still open when two price changes cancel each other out', () => {
    const s = sale(), ids = ['A', 'B', 'C', 'D']
    s.firstItems = ids.map(item_id => ({ item_id, version: 1 }))
    s.versions = [1, 2, 3, 4].flatMap(version => ids.map((id, i) => ({ id, version, quantity: version === 4 && i === 2 ? '2' : '1',
      unit_price: version === 4 ? ['9.99', '10', '10', '10.01'][i] : '10', back: (i === 1 && version > 1) || (i === 0 && version > 2) ? '1' : '0' })))
    s.items = ids.map((id, i) => ({ id, price: ['9.99', '10', '10', '10.01'][i], requested: 0, discount: false }))
    s.lines = ids.map((id, i) => ({ id, quantity: i === 2 ? 2 : 1, grossMajor: i === 2 ? '20' : s.items[i].price, returnedQuantity: i < 2 ? 1 : 0 }))
    s.payments[0] = { id: 'cash', amount: '40', captures: ['40'], refunds: ['10'] }
    s.refunds[0].total_minor = 1000
    expect(roundingOnly(s)?.toString()).toBe('1')
  })

  it('counts both products in a single refund', () => {
    const s = sale()
    s.versions[0].quantity = '6'
    s.lines[0] = { ...s.lines[0], quantity: 7, grossMajor: '38.0492' }
    s.firstItems.push({ item_id: 'C', version: 1 })
    s.versions.push({ ...s.versions[1], id: 'C' })
    s.items.push({ ...s.items[1], id: 'C' })
    s.lines.push({ ...s.lines[1], id: 'C' })
    s.refunds[0].lines.push({ orderLineId: 'C', quantity: 1 })
    s.refunds[0].total_minor = '1088'
    s.payments[0] = { id: 'cash', amount: '43.48', captures: ['43.48'], refunds: ['10.88'] }
    expect(roundingOnly(s)?.toString()).toBe('0')
  })
})

/** One new version of the order: a price or quantity changed, or units came `back` in Admin or at the `till`, which may give `extra`. Amounts are in minor units. */
type Step = { id: string; price?: number; quantity?: number; back?: number; till?: number; extra?: number }

/** An order as its versions tell it. `percent` is a unit's gross per 100 of its price: 107 is 7 % on top, 100 has the tax in the price. */
function story(goods: Record<string, [quantity: number, price: number]>, steps: Step[], decimals = 2, percent = 107): Sale {
  const s = sale(decimals), major = (minor: number) => `${minor}e-${decimals}`, exact = (hundredths: number) => `${hundredths}e-${decimals + 2}`
  const products = Object.entries(goods).map(([id, [quantity, price]]) => ({ id, quantity, price, back: 0, first: 1 }))
  const copy = (version: number) => products.map(item => ({ id: item.id, version, quantity: `${item.quantity}`, unit_price: major(item.price), back: `${item.back}` }))
  const paid = major(Math.round(products.reduce((sum, item) => sum + item.quantity * item.price * percent, 0) / 100))
  s.versions = copy(1)
  s.refunds = []
  for (const [index, { id, price, quantity, back = 0, till = 0, extra = 0 }] of steps.entries()) {
    let item = products.find(product => product.id === id)
    if (!item) products.push(item = { id, quantity: 0, price: 0, back: 0, first: index + 2 })
    Object.assign(item, { price: price ?? item.price, quantity: quantity ?? item.quantity, back: item.back + back + till })
    if (till) s.refunds.push({ ...sale().refunds[0], lines: [{ orderLineId: id, quantity: till }], adjustment_minor: extra,
      total_minor: Math.round(till * item.price * percent / 100) + extra })
    s.versions.push(...copy(index + 2))
  }
  s.firstItems = products.map(item => ({ item_id: item.id, version: item.first }))
  s.items = products.map(item => ({ id: item.id, price: major(item.price), requested: 0, discount: false }))
  s.lines = products.map(item => ({ id: item.id, quantity: item.quantity, returnedQuantity: item.back, grossMajor: exact(item.quantity * item.price * percent) }))
  s.payments = [{ id: 'cash', amount: paid, captures: [paid], refunds: s.refunds.map(row => major(Number(row.total_minor))) }]
  return s
}

describe('#2336 the till compares the goods at their exact prices when a price was changed', () => {
  type Case = [name: string, goods: Parameters<typeof story>[0], steps: Step[], figure: string | null, change?: (order: Sale) => void]
  const goods: Case[1] = { A: [3, 508], B: [1, 508] }
  const backB = { id: 'B', back: 1 }, tillA = { id: 'A', till: 1 }, raised = [backB, tillA, { id: 'A', price: 762 }], tripled = [backB, tillA, { id: 'A', price: 1524 }]
  const worthB = (gross: string, paid: string) => (s: Sale) => {
    s.lines[1].grossMajor = gross
    s.payments[0].amount = s.payments[0].captures[0] = paid
  }

  it.each([0, 2, 3])('counts nothing open when B covers the raised price of A, with %d currency decimals', decimals => {
    expect(roundingOnly(story(goods, raised, decimals))?.toString()).toBe('0')
  })

  it('counts nothing open when B covers the raised price of A, with the tax in the price', () => {
    expect(roundingOnly(story(goods, raised, 2, 100))?.toString()).toBe('0')
  })

  it.each<Case>([
    ['B is worth one cent less than the raise', goods, raised, '1', worthB('5.4256', '21.73')],
    ['B is worth one cent more than the raise', goods, raised, '-1', worthB('5.4456', '21.75')],
    ['A was raised before the till refunded one', { A: [3, 508], B: [1, 762] }, [{ id: 'A', price: 762 }, backB, tillA], '0'],
    ['A was raised again after the till refunded one', { A: [3, 508], B: [5, 254] },
      [{ id: 'B', back: 2 }, { id: 'A', price: 762 }, tillA, { id: 'A', price: 1016 }, { id: 'B', back: 3 }], '0'],
    ['A was refunded at the raised price, then lowered to the old one', { A: [3, 508], B: [1, 254] }, [{ id: 'A', price: 762 }, backB, tillA, { id: 'A', price: 508 }], '0'],
    ['the same, with B worth 2.72 more', goods, [{ id: 'A', price: 762 }, backB, tillA, { id: 'A', price: 508 }], null],
    ['the till gave an extra cent', goods, [backB, { ...tillA, extra: 1 }, { id: 'A', price: 762 }], '1'],
    ['the quantity of A went up as well', { A: [3, 508], B: [5, 254] }, [{ id: 'B', back: 5 }, tillA, { id: 'A', price: 762, quantity: 4 }], '0'],
    ['shipping was added as well', { A: [3, 508], B: [2, 508] }, [{ id: 'B', back: 2 }, tillA, { id: 'A', price: 762 }], '0',
      s => { s.shipping.push({ total: '5.4356', first: 5, ofReturn: false }) }],
    ['B was lowered by 2.54 before it came back', goods, [tillA, { id: 'A', price: 762 }, { id: 'B', price: 254 }, backB], '0'],
    ['B was lowered by 2.55 before it came back', goods, [tillA, { id: 'A', price: 763 }, { id: 'B', price: 253 }, backB], '2.14'],
    ['one A came back in Admin and one at the till before the raise', goods, [{ id: 'A', back: 1 }, tillA, backB, { id: 'A', price: 1524 }], '0'],
    ['one A came back in Admin before the raise and one at the till after it', goods, [{ id: 'A', back: 1 }, { id: 'A', price: 1524 }, tillA, backB], null],
    ['one A came back at the till before the raise and one in Admin after it', goods, [tillA, { id: 'A', price: 1524 }, { id: 'A', back: 1 }, backB], null],
    ['A came back in Admin only, before and after the raise', goods, [{ id: 'A', back: 1 }, { id: 'A', price: 1524 }, { id: 'A', back: 1 }], '0'],
    ['A was sold for nothing and the till refunded one after the raise', { A: [3, 0], B: [3, 508] }, [{ id: 'B', back: 3 }, { id: 'A', price: 508 }, tillA], '0'],
    ['A was sold for nothing and the till took one back before the raise', { A: [3, 0], B: [2, 508] }, [{ id: 'B', back: 2 }, tillA, { id: 'A', price: 508 }], '0'],
    ['A was lowered to nothing', goods, [backB, tillA, { id: 'A', price: 0 }], null],
    ['a return of the raised A was cancelled', goods, [backB, tillA, { id: 'A', back: 1 }, { id: 'A', back: -1 }, { id: 'A', price: 762 }], null],
    ['a return of A was cancelled and its price never changed', goods, [backB, tillA, { id: 'A', back: 1 }, { id: 'A', back: -1 }, { id: 'A', quantity: 4 }], '0'],
    ['the last version of A is missing', goods, raised, null, s => { s.versions = s.versions.filter(row => row.id !== 'A' || row.version !== 4) }],
    ['one version of A is there twice and another is missing', goods, raised, null, s => { s.versions = s.versions.flatMap(row => row.id !== 'A' || row.version < 2 || row.version > 3 ? [row] : row.version === 2 ? [row, row] : []) }],
    ['A has a unit back that no version tells of', goods, tripled, null, s => { s.lines[0].returnedQuantity = 2 }],
    ['the price of a product added after the sale was changed', goods, [backB, tillA, { id: 'C', price: 500, quantity: 1 }, { id: 'C', price: 508 }], '0'],
    ['the till refunded one of two products added after the sale before their price was changed', { A: [3, 508], B: [1, 1008] },
      [backB, { id: 'C', price: 500, quantity: 2 }, { id: 'C', till: 1 }, { id: 'C', price: 508 }], '0'],
    ['A was raised and lowered to the old price, and a return of A was cancelled', goods,
      [backB, tillA, { id: 'A', price: 762 }, { id: 'A', price: 508 }, { id: 'A', back: 1 }, { id: 'A', back: -1 }, { id: 'A', quantity: 4 }], '0'],
    ['the till refunded one A before the raise and one after it', goods, [backB, tillA, { id: 'A', price: 762 }, tillA], '0'],
    ['A was raised and refunded in the same version', { A: [3, 508], B: [1, 762] }, [backB, { ...tillA, price: 762 }], '0'],
    ['the sale had a fee', goods, raised, '0', s => {
      s.items.push({ id: 'fee', fee: '0.1', discount: false, requested: 0 })
      s.payments[0].amount = s.payments[0].captures[0] = '21.84'
    }],
    ['B is worth one and a half cents more than the raise', goods, raised, null, worthB('5.4506', '21.76')],
    ['B is worth just less than one and a half cents more than the raise', goods, raised, '-1.49', worthB('5.4505', '21.76')],
    ['the first version of A is missing', goods, raised, null, s => { s.versions = s.versions.filter(row => row.id !== 'A' || row.version !== 1) }],
    ['the sale was paid more than half a cent short', goods, raised, null, worthB('5.4356', '21.735')],
  ])('when %s', (_name, sold, steps, figure, change = () => {}) => {
    const order = story(sold, steps)
    change(order)
    expect(roundingOnly(order)?.toString() ?? null).toBe(figure)
  })

  // Without the two price changes: four A less the two that came back, plus the one the till refunded, less the three sold.
  it.each([['with', [{ id: 'A', price: 336 }], [{ id: 'A', price: 333 }]], ['without', [], []]])(
    'counts nothing open when one A came back in Admin and one at the till, %s a raise of A in between that was taken back', (_name, raise, lower) => {
      const order = story({ A: [3, 333] }, [...raise, { id: 'A', back: 1 }, ...lower, tillA, { id: 'A', quantity: 4 }], 2, 119)
      expect(roundingOnly(order)?.toString()).toBe('0')
    })

  // One unit left at 10.80 and one the till took back at 12.96, less the two sold for 21.60.
  it('counts A at the raised price it was refunded at, though its price today is the old one', () => {
    const order = story({ A: [2, 10] }, [{ id: 'A', price: 12 }, { id: 'A', back: 1 }, tillA, { id: 'A', price: 10 }, { id: 'A', quantity: 3 }], 3, 108)
    expect(roundingOnly(order)?.toString()).toBe('2.16')
  })

  // Left: A 10.01, B 19.97 and shipping 0.01. Paid: 50.00 less 10.00 and 10.02.
  it('a cent paid back beside a unit is not counted, so a debt of one cent can be missed', () => {
    const order = story({ A: [3, 1000], B: [1, 2000] }, [tillA, { id: 'A', price: 1001 }, { id: 'B', price: 1997 }, tillA], 2, 100)
    order.refunds[1] = { ...order.refunds[1], total_minor: '1002' }
    order.payments[0].refunds[1] = '10.02'
    order.shipping.push({ total: '0.01', first: 6, ofReturn: false })
    expect(roundingOnly(order)?.toString()).toBe('0')
  })

  it.each<Case>([
    ['a product added after the sale was lowered to nothing', goods,
      [backB, tillA, { id: 'C', price: 500, quantity: 1 }, { id: 'C', price: 0 }, { id: 'A', quantity: 4 }], '0'],
    ['a product sold for nothing was raised and set back to nothing', { ...goods, C: [1, 0] },
      [backB, tillA, { id: 'C', price: 100 }, { id: 'C', price: 0 }, { id: 'A', quantity: 4 }], '0'],
    ['a sold product was lowered to nothing and none of it came back', goods, [{ id: 'B', price: 0 }, { id: 'A', quantity: 4 }], null],
    ['a product added after the sale was lowered to nothing and a sold one was raised', goods,
      [...raised, { id: 'C', price: 500, quantity: 1 }, { id: 'C', price: 0 }], null],
  ])('a price of nothing today: %s', (_name, sold, steps, figure) => {
    expect(roundingOnly(story(sold, steps))?.toString() ?? null).toBe(figure)
  })

  // The tax is in the price and 30.00 was paid. A was lowered to 4.00 and three C added at 6.00, of which the till refunded one.
  const lowered: Step[] = [{ id: 'A', price: 400 }, { id: 'C', price: 600, quantity: 3 }, { id: 'C', till: 1 }]
  it.each<[name: string, steps: Step[], shipping: string, figure: string | null]>([
    ['gives no figure when C was lowered and one more came back in Admin', [{ id: 'C', price: 599 }, { id: 'C', back: 1 }], '6.02', null],
    ['counts the cent still open when the price of C never changed', [{ id: 'C', back: 1 }], '6.01', '1'],
    ['counts the cent still open when C was lowered and the versions tell what the till refunded', [{ id: 'C', price: 599 }], '0.03', '1'],
  ])('with a sold product lowered, %s', (_name, steps, total, figure) => {
    const order = story({ A: [3, 1000] }, [...lowered, ...steps], 2, 100)
    order.shipping.push({ total, first: 7, ofReturn: false })
    expect(roundingOnly(order)?.toString() ?? null).toBe(figure)
  })

  // 48.00 was paid. A was lowered and C raised by a cent, and the till refunded one C and one A.
  const cents: Step[] = [{ id: 'A', price: 999 }, { id: 'C', price: 601 }, { id: 'C', till: 1 }, { id: 'A', till: 1 }]
  // 18.25 was paid with 20 % on top. A is back at its price, and C was added after the sale.
  const added: Step[] = [{ id: 'A', price: 509 }, { id: 'B', back: 1 }, { id: 'A', till: 1 }, { id: 'A', price: 449 }, { id: 'C', price: 59, quantity: 2 },
    { id: 'C', till: 1 }, { id: 'A', price: 508 }, { id: 'C', price: 60 }, { id: 'C', back: 1 }]
  it.each<[name: string, goods: Case[1], steps: Step[], shipping: string, percent: number, figure: string]>([
    ['counts the cent still open when both products are back at their old prices, with the tax in the price', { A: [3, 1000], C: [3, 600] },
      [...cents, { id: 'A', price: 1000 }, { id: 'C', price: 600 }, { id: 'C', back: 1 }], '6.01', 100, '1'],
    ['counts nothing open when both products keep their new prices, so none is unclear', { A: [3, 1000], C: [3, 600] },
      [...cents, { id: 'C', back: 1 }], '6.01', 100, '0'],
    ['counts nothing open when only the versions of a product added later are unclear', { A: [2, 508], B: [1, 505] }, added, '5.34', 120, '0'],
  ])('the whole order is counted one way: %s', (_name, sold, steps, total, percent, figure) => {
    const order = story(sold, steps, 2, percent)
    order.shipping.push({ total, first: steps.length + 2, ofReturn: false })
    expect(roundingOnly(order)?.toString()).toBe(figure)
  })
})
