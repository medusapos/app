import { paymentsOfSale, soldWithOrder } from '../sold-with'

const at = (minute: number) => `2026-01-01T08:0${minute}:00.000Z`
const system = (id: string, minute: number) => ({ id, providerId: 'pp_system_default', amountMinor: 1000, capturedMinor: 1000, refundedMinor: 0, createdAt: at(minute) })
const card = (id: string, minute: number) => ({ ...system(id, minute), providerId: 'pp_stripe_terminal', terminalClientPaymentId: `tender_${id}` })
/** A card payment whose reader row is not recorded for this order: it has no tender to refund. */
const authorized = (id: string, minute: number) => ({ ...system(id, minute), providerId: 'pp_stripe_terminal' })
/** The reader took the payments in `reader`; the tender of payment x is `tender_x`. */
const till = (tenderIds: string[] | null, reader: string[] = [], amountMinor: unknown = 1000) => ({ atTill: true, roundingMinor: 0,
  tenders: tenderIds && tenderIds.map(id => ({ id, amountMinor })), reader: reader.map(paymentId => ({ paymentId, tenderId: `tender_${paymentId}` })) })
const web = { atTill: false, roundingMinor: 0, tenders: null, reader: [] }
const ids = (payments: { id: string }[]) => payments.map(payment => payment.id)

describe('the payments of the sale', () => {
  it.each([['till', till(['cash'])], ['till without its tenders', till(null)], ['web', web]])('takes the oldest payment, whatever the order they come in: %s', (_name, sale) => {
    expect(ids(paymentsOfSale([system('a', 3), system('b', 2), system('c', 1)], sale))).toEqual(['c'])
    expect(ids(paymentsOfSale([system('c', 1), system('b', 2)], sale))).toEqual(['c'])
  })
  it('takes the lower id of two payments made at the same time', () => {
    expect(ids(paymentsOfSale([system('b', 1), system('a', 1)], web))).toEqual(['a'])
    expect(ids(paymentsOfSale([system('a', 1), system('b', 1)], web))).toEqual(['a'])
  })
  it('takes no other payment for a till sale the reader took all of', () => {
    expect(ids(paymentsOfSale([system('later', 2), card('x', 1), card('y', 1)], till(['tender_x', 'tender_y'], ['x', 'y'])))).toEqual(['x', 'y'])
  })
  it('takes every reader payment and the oldest other one for a split till sale', () => {
    expect(ids(paymentsOfSale([system('later', 3), system('cash', 2), card('x', 1)], till(['tender_x', 'cash'], ['x'])))).toEqual(['cash', 'x'])
  })
  const cash = system('cash', 3), later = system('later', 4)
  it.each([
    ['card and cash', [authorized('x', 1), cash], ['tender_x', 'cash'], ['x'], ['x', 'cash']],
    ['card, then a later payment', [authorized('x', 1), later], ['tender_x'], ['x'], ['x']],
    ['card and cash, then a later payment', [authorized('x', 1), cash, later], ['tender_x', 'cash'], ['x'], ['x', 'cash']],
    ['a recorded card, another card and cash', [card('x', 1), authorized('y', 2), cash], ['tender_x', 'tender_y', 'cash'], ['x', 'y'], ['x', 'y', 'cash']],
  ])('knows a reader payment whose row is not recorded: %s', (_name, payments, tenderIds, reader, own) => {
    expect(ids(paymentsOfSale(payments, till(tenderIds, reader)))).toEqual(own)
  })
  it.each([
    ['a card sale', ['tender_x'], [later], []],
    ['a card and cash sale', ['tender_x', 'cash'], [cash, later], ['cash']],
  ])('keeps the tender of a reader payment that is no longer live: %s', (_name, tenderIds, payments, own) => {
    expect(ids(paymentsOfSale(payments, { ...till(tenderIds), reader: [{ tenderId: 'tender_x' }] }))).toEqual(own)
  })
  it('takes no payment for a till sale whose every tender is 0', () => {
    expect(paymentsOfSale([later], till(['cash'], [], 0))).toEqual([])
    expect(paymentsOfSale([], till(['cash'], [], 0))).toEqual([])
    expect(ids(paymentsOfSale([cash, later], till(['cash'], [], undefined)))).toEqual(['cash'])
  })
  const x = card('x', 1), y = card('y', 1), rest = system('rest', 3)
  it.each([
    ['card, nothing later', -4, [x, rest], till(['tender_x'], ['x']), ['x', 'rest']],
    ['card, then a later payment', -4, [x, rest, later], till(['tender_x'], ['x']), ['x', 'rest']],
    ['card rounded up, then a later payment', 2, [x, later], till(['tender_x'], ['x']), ['x']],
    ['card whose payment is cancelled, then a later payment', -4, [rest, later], { ...till(['tender_x']), reader: [{ tenderId: 'tender_x' }] }, ['rest']],
    ['cash 0', -4, [rest], till(['cash'], [], 0), ['rest']],
    ['card and cash, then a later payment', -4, [x, cash, later], till(['tender_x', 'cash'], ['x']), ['x', 'cash']],
    ['two cards', -4, [x, y, rest], till(['tender_x', 'tender_y'], ['x', 'y']), ['x', 'y', 'rest']],
  ])('takes the oldest other payment when the roundings wrote off a rest: %s', (_name, roundingMinor, payments, sale, own) => {
    expect(ids(paymentsOfSale(payments, { ...sale, roundingMinor }))).toEqual(own)
  })
  const cash2 = system('cash', 2)
  it.each<[string, unknown[], number, ReturnType<typeof system>[], string[]]>([
    ['S1 no other tender', [], 0, [x, later], ['x']],
    ['S2 no other tender, rounded down', [], -2, [x, rest, later], ['x', 'rest']],
    ['S3 cash 2, all of it rounding', [2], 2, [x, later], ['x']],
    ['S4 cash 2, no rounding', [2], 0, [x, cash2, later], ['x', 'cash']],
    ['S5 cash 5, 2 of it rounding', [5], 2, [x, cash2, later], ['x', 'cash']],
    ['S6 cash 0', [0], 0, [x, later], ['x']],
    ['S7 cash 0, rounded down', [0], -2, [x, rest], ['x', 'rest']],
    ['S8 cash 1 and 1, all of it rounding', [1, 1], 2, [x, later], ['x']],
    ['S9 cash "2", not an integer', ['2'], 2, [x, later], ['x', 'later']],
    ['S10 known limit (#2229, gap 1): the order has lost its rounding of -2, so the rest is missed', [], 0, [x, rest], ['x']],
    ['S13 no other tender, rounded down by 1', [], -1, [x, rest, later], ['x', 'rest']],
  ])('takes another payment of a reader sale only for a rest above 0: %s', (_name, amounts, roundingMinor, payments, own) => {
    const tenders = [{ id: 'tender_x', amountMinor: 1000 }, ...amounts.map((amountMinor, index) => ({ id: `cash_${index}`, amountMinor }))]
    expect(ids(paymentsOfSale(payments, { ...till(null, ['x']), roundingMinor, tenders }))).toEqual(own)
  })
  it.each([['S11 every tender 0', 0, [later], []], ['S12 cash 1000', 1000, [cash, later], ['cash']]])('without a reader: %s', (_name, amountMinor, payments, own) => {
    expect(ids(paymentsOfSale(payments, till(['cash'], [], amountMinor)))).toEqual(own)
  })
  it('takes only the oldest payment of another order, also with a reader row', () => {
    expect(ids(paymentsOfSale([system('first', 1), card('x', 2)], { ...web, reader: [{ paymentId: 'x', tenderId: 'tender_x' }] }))).toEqual(['first'])
  })
  it('takes the oldest payment of another order whose list of tenders is empty', () => {
    expect(ids(paymentsOfSale([system('first', 1), later], { ...web, tenders: [] }))).toEqual(['first'])
  })
  it('takes none when there is none', () => expect(paymentsOfSale([], web)).toEqual([]))
})

describe('shipping sold with the order', () => {
  const method = { id: 'sm', createdAt: at(2) }
  const version = (first: number) => ({ first, ofReturn: false })
  it('is there from the first version of the order', () => {
    for (const atTill of [true, false]) {
      expect(soldWithOrder(method, version(1), { atTill, payment: null })).toBe(true)
      expect(soldWithOrder(method, version(1), { atTill, payment: system('early', 1) })).toBe(true)
    }
  })
  it('is never the shipping of a return, an exchange or a claim', () => {
    for (const atTill of [true, false]) for (const first of [1, 2]) {
      expect(soldWithOrder(method, { first, ofReturn: true }, { atTill, payment: system('pay', 3) })).toBe(false)
    }
  })
  it('is not shipping of a later version of a till order, whenever it was paid', () => {
    expect(soldWithOrder(method, version(2), { atTill: true, payment: system('pay', 3) })).toBe(false)
  })
  it('is not shipping of a later version of an order nobody paid', () => {
    expect(soldWithOrder(method, version(2), { atTill: false, payment: null })).toBe(false)
  })
  it.each([['after', 3, true], ['when', 2, true], ['before', 1, false]])('of a later version, other order: paid %s it was added', (_name, minute, sold) => {
    const sale = { atTill: false, payment: system('pay', minute) }
    expect(soldWithOrder(method, version(2), sale)).toBe(sold)
    expect(soldWithOrder({ ...method, createdAt: new Date(method.createdAt) }, version(2), sale)).toBe(sold)
  })
})
