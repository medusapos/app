import { paymentsOfSale, soldWithOrder } from '../sold-with'

const at = (minute: number) => `2026-01-01T08:0${minute}:00.000Z`
const system = (id: string, minute: number) => ({ id, providerId: 'pp_system_default', amountMinor: 1000, capturedMinor: 1000, refundedMinor: 0, createdAt: at(minute) })
const card = (id: string, minute: number) => ({ ...system(id, minute), providerId: 'pp_stripe_terminal', terminalClientPaymentId: `tender_${id}` })
const till = (tenderIds: string[] | null, terminalTenderIds: string[] = []) => ({ atTill: true, tenderIds, terminalTenderIds })
const web = { atTill: false, tenderIds: null, terminalTenderIds: [] }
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
    expect(ids(paymentsOfSale([system('later', 2), card('x', 1), card('y', 1)], till(['tender_x', 'tender_y'], ['tender_x', 'tender_y'])))).toEqual(['x', 'y'])
  })
  it('takes every reader payment and the oldest other one for a split till sale', () => {
    expect(ids(paymentsOfSale([system('later', 3), system('cash', 2), card('x', 1)], till(['tender_x', 'cash'], ['tender_x'])))).toEqual(['cash', 'x'])
  })
  it('takes none when there is none', () => expect(paymentsOfSale([], web)).toEqual([]))
})

describe('shipping sold with the order', () => {
  const method = { id: 'sm', createdAt: at(2) }
  it('is there from the first version of the order', () => {
    for (const atTill of [true, false]) {
      expect(soldWithOrder(method, 1, { atTill, payment: null })).toBe(true)
      expect(soldWithOrder(method, 1, { atTill, payment: system('early', 1) })).toBe(true)
    }
  })
  it('is not shipping of a later version of a till order, whenever it was paid', () => {
    expect(soldWithOrder(method, 2, { atTill: true, payment: system('pay', 3) })).toBe(false)
  })
  it('is not shipping of a later version of an order nobody paid', () => {
    expect(soldWithOrder(method, 2, { atTill: false, payment: null })).toBe(false)
  })
  it.each([['after', 3, true], ['when', 2, true], ['before', 1, false]])('of a later version, other order: paid %s it was added', (_name, minute, sold) => {
    const sale = { atTill: false, payment: system('pay', minute) }
    expect(soldWithOrder(method, 2, sale)).toBe(sold)
    expect(soldWithOrder({ ...method, createdAt: new Date(method.createdAt) }, 2, sale)).toBe(sold)
  })
})
