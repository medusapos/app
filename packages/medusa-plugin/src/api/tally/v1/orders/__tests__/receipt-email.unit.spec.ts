import { decorateCartTotals } from '@medusajs/framework/utils'
import { buildReceiptNotification, isTillOrder, parseReceiptEmailBody, type ReceiptOrder } from '../receipt-email'

const order: ReceiptOrder = {
  id: 'order_1', display_id: 7, currency_code: 'eur', created_at: '2026-01-02T00:00:00.000Z', is_draft_order: false,
  metadata: {
    tally_client_id: 'client-1', tally_created_at: '2026-01-01T09:00:00.000Z',
    tally_pos_totals: { v: 1, currency: 'EUR', exponent: 2,
      settlement: { subtotalMinor: 840, discountMinor: 0, taxMinor: 160, totalMinor: 1000 } },
  },
  raw_total: { value: '10' }, raw_subtotal: { value: '8.40336134453781512605' },
  raw_tax_total: { value: '1.59663865546218487395' }, raw_discount_total: { value: '0' }, raw_shipping_total: { value: 0 },
  items: [
    { id: 'ordli_1', title: 'Coffee', variant_title: 'Large', variant_sku: 'A',
      raw_quantity: { value: '2' }, raw_unit_price: { value: '4.5' }, raw_total: { value: '9' } },
    { id: 'ordli_2', title: 'Service fee', variant_title: null, variant_sku: null,
      raw_quantity: { value: 1 }, raw_unit_price: { value: 1 }, raw_total: { value: 1 } },
  ],
}

it('parses an email and defaults saveToBilling to false', () => {
  expect(parseReceiptEmailBody({ email: 'Buyer@Example.com' })).toEqual({
    ok: true, value: { email: 'Buyer@Example.com', saveToBilling: false },
  })
  expect(parseReceiptEmailBody({ email: 'buyer@example.com', saveToBilling: true })).toEqual({
    ok: true, value: { email: 'buyer@example.com', saveToBilling: true },
  })
})

it.each([
  null, [], {}, { email: 42 }, { email: 'invalid' }, { email: ' buyer@example.com' },
  { email: 'a'.repeat(243) + '@example.com' },
])('refuses %j', body => {
  expect(parseReceiptEmailBody(body)).toEqual({ ok: false, message: 'email: expected an email address of at most 254 characters' })
})

it('refuses a non-boolean saveToBilling after the email error', () => {
  expect(parseReceiptEmailBody({ email: 'invalid', saveToBilling: 'yes' })).toEqual({
    ok: false, message: 'email: expected an email address of at most 254 characters; saveToBilling: expected a boolean',
  })
  expect(parseReceiptEmailBody({ email: 'buyer@example.com', saveToBilling: 'yes' })).toEqual({
    ok: false, message: 'saveToBilling: expected a boolean',
  })
})

it('takes a clientEmailId of 1 to 64 characters and refuses anything else', () => {
  for (const clientEmailId of ['a', 'a'.repeat(64)]) {
    expect(parseReceiptEmailBody({ email: 'buyer@example.com', clientEmailId })).toEqual({
      ok: true, value: { email: 'buyer@example.com', saveToBilling: false, clientEmailId } })
  }
  for (const clientEmailId of ['', 'a'.repeat(65), 7, null]) {
    expect(parseReceiptEmailBody({ email: 'buyer@example.com', clientEmailId })).toEqual({
      ok: false, message: 'clientEmailId: expected a string of 1 to 64 characters' })
  }
})

it('puts the key on the notification only when there is one', () => {
  expect(buildReceiptNotification(order, 'buyer@example.com')).not.toHaveProperty('idempotency_key')
  expect(buildReceiptNotification(order, 'buyer@example.com', [], 'key-1')).toHaveProperty('idempotency_key', 'key-1')
})

it.each([
  [{ metadata: { tally_client_id: 'c' } }, true],
  [{ metadata: { tally_client_id: 'c' }, is_draft_order: true }, false],
  [{ metadata: null }, false],
  [{}, false],
  [{ metadata: { tally_client_id: 7 } }, false],
] as const)('isTillOrder %j', (value, expected) => {
  expect(isTillOrder(value)).toBe(expected)
})

it("builds the email notification from the order and the till's figures", () => {
  const notification = buildReceiptNotification(order, 'buyer@example.com')
  expect(notification).toEqual({
    to: 'buyer@example.com', channel: 'email', template: 'tally-pos-receipt', trigger_type: 'tally.receipt_email',
    resource_id: 'order_1', resource_type: 'order',
    data: {
      order: {
        id: 'order_1', displayId: '7', clientOrderId: 'client-1', createdAt: '2026-01-01T09:00:00.000Z',
        currencyCode: 'eur', exponent: 2,
        items: [
          { title: 'Coffee', variantTitle: 'Large', sku: 'A', quantity: 2, unitPriceMinor: 450, totalMinor: 900, returnedQuantity: 0 },
          { title: 'Service fee', variantTitle: null, sku: null, quantity: 1, unitPriceMinor: 100, totalMinor: 100, returnedQuantity: 0 },
        ],
        subtotalMinor: 840, taxTotalMinor: 160, discountTotalMinor: 0, shippingTotalMinor: 0, totalMinor: 1000,
        refundedMinor: 0, customerTaxIds: [], payments: [], note: null, customer: { name: null, company: null },
      },
      posTotals: order.metadata!.tally_pos_totals,
    },
  })
  expect(notification.data.posTotals).not.toBe(order.metadata!.tally_pos_totals)
})

it("falls back to the order's own time and null figures", () => {
  const notification = buildReceiptNotification({ ...order, metadata: { tally_client_id: 'client-1' } }, 'buyer@example.com')
  expect(notification.data.order.createdAt).toBe('2026-01-02T00:00:00.000Z')
  expect(notification.data.posTotals).toBeNull()
})

it("uses the currency's own exponent", () => {
  const notification = buildReceiptNotification({ ...order, currency_code: 'jpy', raw_total: { value: '1000' } }, 'buyer@example.com')
  expect(notification.data.order.exponent).toBe(0)
  expect(notification.data.order.totalMinor).toBe(1000)
})

const withTaxIds = (taxIds: unknown) =>
  buildReceiptNotification({ ...order, metadata: { tally_client_id: 'client-1', tally_customer_tax_ids: taxIds } }, 'buyer@example.com')

it("carries the sale's customer Tax IDs as stored, in order", () => {
  const stored = [{ type: 'eu_vat', value: 'DE123456789', country: 'DE' }, { type: 'other', value: ' abc-1 ' }]
  const notification = withTaxIds(stored)
  expect(notification.data.order.customerTaxIds).toEqual([
    { type: 'eu_vat', value: 'DE123456789', country: 'DE' }, { type: 'other', value: ' abc-1 ' },
  ])
  expect(Object.keys(notification.data.order.customerTaxIds[1])).toEqual(['type', 'value'])
  expect(notification.data.order.customerTaxIds).not.toBe(stored)
  expect(notification.data.order.customerTaxIds[0]).not.toBe(stored[0])
})

it.each([
  ['a non-array', { type: 'eu_vat', value: 'DE1' }, []],
  ['null', null, []],
  ['an empty value', [{ type: 'eu_vat', value: '' }, { type: 'other', value: 'X1' }], [{ type: 'other', value: 'X1' }]],
  ['a non-string type', [{ type: 7, value: 'DE1' }, { type: 'other', value: 'X1' }], [{ type: 'other', value: 'X1' }]],
  ['a non-object entry', ['DE1', null, ['eu_vat', 'DE1'], { type: 'other', value: 'X1' }], [{ type: 'other', value: 'X1' }]],
  ['a non-string country', [{ type: 'eu_vat', value: 'DE1', country: 49 }], [{ type: 'eu_vat', value: 'DE1' }]],
] as const)('drops %s', (_label, stored, expected) => {
  expect(withTaxIds(stored).data.order.customerTaxIds).toStrictEqual(expected)
})

type Line = { price: string; quantity: number; discount?: string; discountInclusive?: boolean; mark?: string | null
  received?: number; dismissed?: number; requested?: number }
type Sale = { taxInclusive: boolean; lines: Line[]; shipping?: string; adminShipping?: string; refunds?: string[] }

// The order as query.graph returns it, with the live totals from Medusa's own calculation (`detail` included).
function graphOrder({ taxInclusive, lines, shipping, adminShipping, refunds = [] }: Sale): ReceiptOrder {
  const charge = { is_tax_inclusive: taxInclusive, tax_lines: [{ rate: 19 }] }
  const rows = lines.map((line, index) => ({
    ...charge, id: `ordli_${index}`, title: `Item ${index}`, raw_quantity: { value: String(line.quantity) }, raw_unit_price: { value: line.price },
    metadata: line.mark === null ? null : { [line.mark ?? 'tally_line_uuid']: `uuid-${index}` },
    adjustments: line.discount ? [{ raw_amount: { value: line.discount }, is_tax_inclusive: line.discountInclusive ?? taxInclusive }] : [],
    detail: { return_requested_quantity: line.requested ?? 0, return_received_quantity: line.received ?? 0,
      return_dismissed_quantity: line.dismissed ?? 0 },
  }))
  const methods = [{ value: shipping, metadata: { tally_shipping_uuid: 'uuid-shipping' } }, { value: adminShipping, metadata: null }]
    .flatMap(({ value, metadata }, index) => value ? [{ ...charge, id: `ordsm_${index}`, raw_amount: { value }, adjustments: [], metadata }] : [])
  const live: ReturnType<typeof decorateCartTotals> & { items?: { total: unknown }[] } = decorateCartTotals(structuredClone({ items: rows, shipping_methods: methods }) as never)
  const raw = (amount: unknown) => ({ value: (amount as { raw: { value: string } }).raw.value })
  return {
    ...order, items: rows.map((row, index) => ({ ...row, raw_total: raw(live.items![index].total) })), shipping_methods: methods,
    raw_total: raw(live.total), raw_subtotal: raw(live.subtotal), raw_tax_total: raw(live.tax_total),
    raw_discount_total: raw(live.discount_total), raw_shipping_total: raw(live.shipping_total),
    payment_collections: [{ payments: [{ canceled_at: null, refunds: refunds.map(value => ({ raw_amount: { value } })) }] }],
  }
}
const receipt = (value: ReceiptOrder) => buildReceiptNotification(value, 'buyer@example.com').data.order
const back = (sale: Sale, returned: Partial<Line>, refund: string): Sale =>
  ({ ...sale, refunds: [refund], lines: sale.lines.map((line, index) => index ? line : { ...line, ...returned }) })

const coffee: Line = { price: '3.33', quantity: 3 }
it.each<[string, Sale, Partial<Line>, string, Record<string, number>]>([
  ['2: tax in the price', { taxInclusive: true, lines: [coffee] }, { received: 1 }, '3.33',
    { subtotalMinor: 839, taxTotalMinor: 160, discountTotalMinor: 0, shippingTotalMinor: 0, totalMinor: 999 }],
  ['3: tax added, a damaged unit', { taxInclusive: false, lines: [{ price: '2', quantity: 3 }] }, { dismissed: 1 }, '2.38',
    { subtotalMinor: 600, taxTotalMinor: 114, discountTotalMinor: 0, shippingTotalMinor: 0, totalMinor: 714 }],
  ['4: a line discount', { taxInclusive: true, lines: [{ ...coffee, discount: '1' }] }, { received: 1 }, '3.00',
    { subtotalMinor: 839, taxTotalMinor: 144, discountTotalMinor: 100, shippingTotalMinor: 0, totalMinor: 899 }],
  ['4: a cart discount kept net on both lines',
    { taxInclusive: true, lines: [{ ...coffee, discount: '0.84', discountInclusive: false }, { price: '5', quantity: 1, discount: '0.42', discountInclusive: false }] },
    { received: 2 }, '6.00', { subtotalMinor: 1260, taxTotalMinor: 215, discountTotalMinor: 150, shippingTotalMinor: 0, totalMinor: 1349 }],
  ['5: everything back', { taxInclusive: true, lines: [coffee] }, { received: 2, dismissed: 1 }, '9.99',
    { subtotalMinor: 839, taxTotalMinor: 160, discountTotalMinor: 0, shippingTotalMinor: 0, totalMinor: 999 }],
  ['6: with shipping', { taxInclusive: true, lines: [coffee], shipping: '5.95' }, { received: 1 }, '3.33',
    { subtotalMinor: 1339, taxTotalMinor: 255, discountTotalMinor: 0, shippingTotalMinor: 595, totalMinor: 1594 }],
  ['6: with a fee', { taxInclusive: true, lines: [coffee, { price: '1', quantity: 1, mark: 'tally_fee_uuid' }] }, { received: 1 }, '3.33',
    { subtotalMinor: 924, taxTotalMinor: 175, discountTotalMinor: 0, shippingTotalMinor: 0, totalMinor: 1099 }],
])('keeps the figures of the sale after a return, row %s', (_row, sale, returned, refund, figures) => {
  const before = receipt(graphOrder(sale))
  expect(before).toMatchObject({ ...figures, refundedMinor: 0 })
  const returnedOrder = graphOrder(back(sale, returned, refund))
  expect(Number(returnedOrder.raw_total.value)).toBeLessThan(before.totalMinor / 100 - 1)
  const queried = structuredClone(returnedOrder)
  const [first, ...rest] = before.items
  expect(receipt(returnedOrder)).toEqual({ ...before, refundedMinor: Math.round(Number(refund) * 100),
    items: [{ ...first, returnedQuantity: (returned.received ?? 0) + (returned.dismissed ?? 0) }, ...rest] })
  expect(returnedOrder).toEqual(queried)
})

it('leaves out the shipping Admin charged for the return, only once a unit came back', () => {
  const sale: Sale = { taxInclusive: true, lines: [coffee], shipping: '5.95' }
  const before = receipt(graphOrder(sale))
  expect(before).toMatchObject({ subtotalMinor: 1339, taxTotalMinor: 255, discountTotalMinor: 0, shippingTotalMinor: 595, totalMinor: 1594 })
  const returnedOrder = graphOrder(back({ ...sale, adminShipping: '4' }, { received: 1 }, '3.33'))
  const queried = structuredClone(returnedOrder)
  expect(receipt(returnedOrder)).toEqual({ ...before, refundedMinor: 333, items: [{ ...before.items[0], returnedQuantity: 1 }] })
  expect(returnedOrder).toEqual(queried)
  expect(receipt(graphOrder({ ...sale, adminShipping: '4' }))).toEqual({ ...before,
    subtotalMinor: 1676, taxTotalMinor: 318, shippingTotalMinor: 995, totalMinor: 1994 })
})

it('leaves that shipping out of a sale without shipping too, whatever its metadata', () => {
  const sale: Sale = { taxInclusive: true, lines: [coffee] }
  const before = receipt(graphOrder(sale))
  expect(before).toMatchObject({ subtotalMinor: 839, taxTotalMinor: 160, shippingTotalMinor: 0, totalMinor: 999 })
  const returnedOrder = graphOrder(back({ ...sale, adminShipping: '4' }, { received: 1 }, '3.33'))
  returnedOrder.shipping_methods![0]!.metadata = { note: 'return label' }
  expect(receipt(returnedOrder)).toEqual({ ...before, refundedMinor: 333, items: [{ ...before.items[0], returnedQuantity: 1 }] })
})

it.each<[string, string | undefined, Record<string, number>]>([
  ['without shipping', undefined, { subtotalMinor: 3000, taxTotalMinor: 570, shippingTotalMinor: 0, totalMinor: 3570 }],
  ['with shipping', '5.95', { subtotalMinor: 3595, taxTotalMinor: 683, shippingTotalMinor: 708, totalMinor: 4278 }],
])('leaves that shipping out with tax added to the price, a sale %s', (_name, shipping, figures) => {
  const sale: Sale = { taxInclusive: false, lines: [{ price: '10', quantity: 3 }], shipping }
  const before = receipt(graphOrder(sale))
  expect(before).toMatchObject({ ...figures, refundedMinor: 0 })
  const returnedOrder = graphOrder(back({ ...sale, adminShipping: '4' }, { received: 1 }, '11.90'))
  expect(receipt(returnedOrder)).toEqual({ ...before, refundedMinor: 1190, items: [{ ...before.items[0], returnedQuantity: 1 }] })
})

it('keeps every shipping charge of the till', () => {
  const returnedOrder = graphOrder(back({ taxInclusive: true, lines: [coffee], shipping: '5.95' }, { received: 1 }, '3.33'))
  const [method] = returnedOrder.shipping_methods!
  returnedOrder.shipping_methods!.push({ ...method!, id: 'ordsm_second', raw_amount: { value: '2' }, metadata: { tally_shipping_uuid: 'uuid-second' } })
  expect(receipt(returnedOrder)).toMatchObject({ subtotalMinor: 1508, taxTotalMinor: 286, shippingTotalMinor: 795, totalMinor: 1794 })
})

// Totals no calculation gives, so a figure that was worked out again shows.
const marked = (sale: Sale): ReceiptOrder => {
  const value = graphOrder(sale)
  return { ...value, raw_total: { value: '70.01' }, raw_subtotal: { value: '70.02' }, raw_tax_total: { value: '70.03' },
    raw_discount_total: { value: '70.04' }, raw_shipping_total: { value: '70.05' },
    items: value.items!.map(item => ({ ...item!, raw_total: { value: '70.06' } })) }
}
const liveFigures = { totalMinor: 7001, subtotalMinor: 7002, taxTotalMinor: 7003, discountTotalMinor: 7004, shippingTotalMinor: 7005 }

it.each<[string, Sale, number[], number]>([
  ['1: nothing returned', { taxInclusive: false, lines: [coffee] }, [0], 0],
  ['7: only money refunded', { taxInclusive: true, lines: [coffee], refunds: ['1.10', '0.05'] }, [0], 115],
  ['a return only requested', { taxInclusive: true, lines: [{ ...coffee, requested: 1 }] }, [0], 0],
  ["8: an item without the till's mark", { taxInclusive: true, refunds: ['3.33'],
    lines: [{ ...coffee, received: 1 }, { price: '4', quantity: 1, mark: null }] }, [1, 0], 333],
])("keeps the order's current figures, row %s", (_row, sale, returned, refundedMinor) => {
  expect(receipt(marked(sale))).toMatchObject({ ...liveFigures, refundedMinor,
    items: returned.map(returnedQuantity => ({ totalMinor: 7006, returnedQuantity })) })
})

it("keeps the order's current figures when the calculation fails", () => {
  const value = marked({ taxInclusive: true, lines: [{ ...coffee, received: 1 }] })
  value.items![0]!.adjustments = [{ raw_amount: { value: 'x' } }]
  expect(receipt(value)).toMatchObject({ ...liveFigures, items: [{ totalMinor: 7006, returnedQuantity: 1 }] })
})

it('leaves out the refunds of a canceled payment', () => {
  const refunds = [{ raw_amount: { value: '2.50' } }, null]
  expect(receipt({ ...order, payment_collections: [{ payments: [{ canceled_at: '2026-01-02T00:00:00.000Z', refunds }, { refunds }, null] }, null] })
    .refundedMinor).toBe(250)
})

const sold = (metadata: Record<string, unknown>, billing_address?: ReceiptOrder['billing_address']) =>
  receipt({ ...order, metadata: { tally_client_id: 'client-1', ...metadata }, billing_address })

it('carries how the sale was paid, without the references', () => {
  const cash = { clientPaymentId: 'p1', method: 'cash', amountMinor: 700, tenderedMinor: 1000, changeMinor: 300 }
  const card = { clientPaymentId: 'p2', method: 'external', methodId: 'pp_stripe', amountMinor: 300, reference: 'pi_1', sessionId: 's1' }
  expect(sold({ tally_payments: [cash] }).payments).toStrictEqual([
    { method: 'cash', methodId: null, amountMinor: 700, tenderedMinor: 1000, changeMinor: 300 }])
  expect(sold({ tally_payments: [card, cash] }).payments).toStrictEqual([
    { method: 'external', methodId: 'pp_stripe', amountMinor: 300, tenderedMinor: null, changeMinor: null },
    { method: 'cash', methodId: null, amountMinor: 700, tenderedMinor: 1000, changeMinor: 300 },
  ])
})

it('leaves out only the payments whose ids are handed over as not captured', () => {
  const cash = { clientPaymentId: 'p1', method: 'cash', amountMinor: 700, tenderedMinor: 1000, changeMinor: 300 }
  const card = { clientPaymentId: 'p2', method: 'external', methodId: 'pp_stripe', amountMinor: 300 }
  const { clientPaymentId: _id, ...unnamed } = card
  const payments = (stored: unknown[], ids?: string[]) => buildReceiptNotification(
    { ...order, metadata: { tally_client_id: 'client-1', tally_payments: stored } }, 'buyer@example.com', ids).data.order.payments
  const cashEntry = { method: 'cash', methodId: null, amountMinor: 700, tenderedMinor: 1000, changeMinor: 300 }
  const cardEntry = { method: 'external', methodId: 'pp_stripe', amountMinor: 300, tenderedMinor: null, changeMinor: null }
  expect(payments([cash, card], ['p2'])).toStrictEqual([cashEntry])
  expect(payments([card], ['p2'])).toStrictEqual([])
  expect(payments([cash, card], ['p3'])).toStrictEqual([cashEntry, cardEntry])
  expect(payments([unnamed, card, cash], ['p2'])).toStrictEqual([cardEntry, cashEntry])
})

const kept = { method: 'cash', methodId: null, amountMinor: 5, tenderedMinor: null, changeMinor: null }
it.each<[string, unknown, unknown[]]>([
  ['missing', undefined, []], ['not an array', { method: 'cash', amountMinor: 5 }, []],
  ['entries that are not objects', [null, 'cash', [5], { method: 'cash', amountMinor: 5 }], [kept]],
  ['a text or broken amount', [{ method: 'cash', amountMinor: '5' }, { method: 'cash', amountMinor: 1.5 }, { method: 'cash', amountMinor: 5 }], [kept]],
  ['no method', [{ amountMinor: 5 }, { method: '', amountMinor: 5 }, { method: 7, amountMinor: 5 }, { method: 'cash', amountMinor: 5 }], [kept]],
  ['other fields of another type', [{ method: 'cash', amountMinor: 5, methodId: 7, tenderedMinor: '10', changeMinor: {} }], [kept]],
])('leaves out unusable payments: %s', (_label, stored, expected) => {
  expect(sold({ tally_payments: stored }).payments).toStrictEqual(expected)
})

it.each([[' Gift wrap\n', ' Gift wrap\n'], [' \n ', null], [undefined, null], [7, null]])('carries the note %j as %j', (stored, expected) => {
  expect(sold({ tally_note: stored }).note).toBe(expected)
})

const billing = { first_name: ' Ada ', last_name: 'Byron', company: ' Engines Ltd ' }
it.each<[string, unknown, ReceiptOrder['billing_address'], { name: string | null; company: string | null }]>([
  ['the billing address', undefined, billing, { name: 'Ada Byron', company: 'Engines Ltd' }],
  ['only a last name', undefined, { first_name: ' ', last_name: 'Byron', company: '' }, { name: 'Byron', company: null }],
  ["the till's address as a whole", { firstName: 'Anna', lastName: ' Hansen ', country: 'DK' }, billing, { name: 'Anna Hansen', company: null }],
  ["the till's address with only a company", { company: 'Nygade ApS' }, billing, { name: null, company: 'Nygade ApS' }],
  ["a till's address of another type", 'Anna', billing, { name: 'Ada Byron', company: 'Engines Ltd' }],
  ["values of another type", { firstName: 7, lastName: null, company: {} }, billing, { name: null, company: null }],
  ['no address', undefined, null, { name: null, company: null }],
  ["the store's address of a walk-in", undefined, { first_name: null, last_name: null, company: null }, { name: null, company: null }],
])('names the customer from %s', (_label, stored, address, expected) => {
  expect(sold({ tally_customer_billing: stored }, address).customer).toStrictEqual(expected)
})
