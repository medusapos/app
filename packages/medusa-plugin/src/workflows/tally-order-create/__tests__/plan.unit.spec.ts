import type { OrderCreatePayload } from '@tallyui/core' with { 'resolution-mode': 'import' }
import { customerWarnings, figuresWarnings, fulfillmentGroups, planOrderCreate, totalWarnings } from '../plan'
import type { PlanContext } from '../plan'
import type { OrderCreatePayloadV3 } from '../fiscal-figures'

const payload: OrderCreatePayload = {
  clientOrderId: 'client_order', createdAt: '2026-09-23T10:00:00Z', currency: 'EUR',
  pricesIncludeTax: true,
  lines: [
    { clientLineId: 'line_1', variantId: 'variant_1', title: 'First', quantity: 2, unitPriceMinor: 850 },
    { clientLineId: 'line_2', variantId: 'variant_2', quantity: 1, unitPriceMinor: 5 },
  ],
  subtotalMinor: 1409, taxMinor: 296, totalMinor: 1705,
  payments: [{ clientPaymentId: 'payment_1', method: 'cash', amountMinor: 1705, tenderedMinor: 2000, changeMinor: 295 }],
  customer: { email: 'buyer@example.com' }, registerId: 'register_1', cashierRef: 'cashier_1',
  locationId: 'client_location',
}
const ctx: PlanContext = {
  customer: null,
  commandId: 'command_1', region: { id: 'region_1', currency_code: 'eUr', country_codes: ['ES', 'fr'] },
  salesChannelId: 'channel_1',
  location: {
    id: 'location_1',
    address: { address_1: '1 Main St', address_2: null, city: 'Madrid', country_code: 'Es', province: 'Madrid', postal_code: '28001', phone: '123' },
  },
  variants: { variant_1: { id: 'variant_1' }, variant_2: { id: 'variant_2' } },
}

describe('version 12 informational fields', () => {
  it('copies order meta, customer tax IDs and edited SKU only at version 12', () => {
    const meta = [{ key: 'table', value: '4' }, { key: 'Gift wrap', value: '' }]
    const taxIds = [{ type: 'eu_vat', value: 'DE123456789', country: 'DE' }, { type: 'other', value: '42' }]
    const sale = { ...payload, meta, customer: { taxIds }, lines: [{ ...payload.lines[0], sku: 'EDITED-1' }, payload.lines[1]] }
    const v12 = planOrderCreate(sale, ctx, 12), v11 = planOrderCreate(sale, ctx, 11)
    if (!v12.ok || !v11.ok) throw new Error('Expected both plans')
    const { metadata, items } = v12.plan.draftOrder
    expect(metadata.tally_order_meta).toStrictEqual(meta)
    expect(metadata.tally_customer_tax_ids).toStrictEqual(taxIds)
    expect(items[0].metadata.tally_sku).toBe('EDITED-1')
    expect(items[1].metadata).not.toHaveProperty('tally_sku')
    expect(v11.plan.draftOrder.metadata).not.toHaveProperty('tally_order_meta')
    expect(v11.plan.draftOrder.metadata).not.toHaveProperty('tally_customer_tax_ids')
    expect(v11.plan.draftOrder.items[0].metadata).not.toHaveProperty('tally_sku')
  })

  it('omits empty order meta and customer tax IDs at version 12', () => {
    const result = planOrderCreate({ ...payload, meta: [], customer: { taxIds: [] } }, ctx, 12)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_order_meta')
    expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_customer_tax_ids')
  })
})

describe('version 11 informational addresses', () => {
  const store = { ...ctx.location.address, country_code: 'es' }

  it('strips NUL and replaces lone surrogates in both addresses', () => {
    const billing = { country: 'FR', city: 'Pa\0ris', address1: 'x\ud800' }, shipping = { country: 'FR', city: 'Ly\0on' }
    const sale = { ...payload, customer: { billing, shipping } }
    const result = planOrderCreate(sale, ctx, 11)
    if (!result.ok) throw new Error('Expected a plan')
    const { billing_address, metadata } = result.plan.draftOrder
    expect(billing_address).toMatchObject({ city: 'Paris', address_1: 'x\uFFFD' })
    expect(metadata.tally_customer_shipping).toEqual({ country: 'FR', city: 'Lyon' })
    expect(metadata).not.toHaveProperty('tally_customer_billing')
    expect(sale.customer.billing.city).toBe('Pa\0ris')
  })

  it('keeps a 255-character billing on the order', () => {
    const billing = { country: 'FR', address1: 'a'.repeat(255) }
    const result = planOrderCreate({ ...payload, customer: { billing } }, ctx, 11)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.billing_address.address_1).toBe(billing.address1)
    expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_customer_billing')
  })

  it('keeps a billing with a field over 255 characters in metadata', () => {
    const billing = { country: 'FR', city: 'Pa\0ris', address1: 'a'.repeat(256) }, shipping = { country: 'FR', address2: 'b'.repeat(300) }
    const result = planOrderCreate({ ...payload, customer: { billing, shipping } }, ctx, 11)
    if (!result.ok) throw new Error('Expected a plan')
    const { billing_address, shipping_address, metadata } = result.plan.draftOrder
    expect(billing_address).toEqual(store)
    expect(shipping_address).toEqual(store)
    expect(metadata.tally_customer_billing).toEqual({ country: 'FR', city: 'Paris', address1: 'a'.repeat(256) })
    expect(metadata.tally_customer_shipping).toEqual(shipping)
  })

  it('keeps billing without a country in metadata', () => {
    const billing = { city: 'Paris' }
    const result = planOrderCreate({ ...payload, customer: { billing } }, ctx, 11)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.billing_address).toEqual(store)
    expect(result.plan.draftOrder.metadata.tally_customer_billing).toEqual(billing)
  })

  it('keeps both store addresses when only customer shipping is sent', () => {
    const shipping = { country: 'FR', address1: '12 rue de Rivoli' }
    const result = planOrderCreate({ ...payload, customer: { shipping } }, ctx, 11)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.billing_address).toEqual(store)
    expect(result.plan.draftOrder.shipping_address).toEqual(store)
    expect(result.plan.draftOrder.metadata.tally_customer_shipping).toEqual(shipping)
  })

  it('omits empty and absent fields from usable billing', () => {
    const result = planOrderCreate({ ...payload, customer: { billing: { country: 'FR', company: '' } } }, ctx, 11)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.billing_address).toStrictEqual({ country_code: 'fr' })
  })

  it('maps Danish billing and keeps the linked Medusa customer', () => {
    const billing = { country: 'Dk', firstName: 'Anna', lastName: 'Hansen', company: 'Nord', address1: 'Nygade 1',
      address2: 'Floor 2', city: 'Copenhagen', state: 'Hovedstaden', postcode: '1164', phone: '+45 12345678' }
    const customer = { id: 'cus_1' }
    const result = planOrderCreate({ ...payload, customer: { billing, customerId: customer.id } },
      { ...ctx, region: { ...ctx.region, country_codes: ['ES', 'DK'] }, customer }, 11)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.customer_id).toBe(customer.id)
    expect(result.plan.draftOrder.billing_address).toEqual({ country_code: 'dk', first_name: 'Anna', last_name: 'Hansen',
      company: 'Nord', address_1: 'Nygade 1', address_2: 'Floor 2', city: 'Copenhagen', province: 'Hovedstaden',
      postal_code: '1164', phone: '+45 12345678' })
    expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_customer_billing')
  })
})

describe('cash roundings', () => {
  const region = { ...ctx.region, metadata: { tally_cash_rounding_increment: '0.05' } }
  const cash = (amountMinor: number, clientPaymentId = 'cash') => ({ clientPaymentId, method: 'cash' as const, amountMinor })
  const card = (amountMinor: number) => ({ clientPaymentId: 'card', method: 'external' as const, amountMinor })
  const entry = (minor: number, paymentId = 'cash') => ({ paymentId, minor })

  it.each([
    ['cash down', [cash(1190)], [entry(-2)], 1190, -2, '11.92'],
    ['cash up', [cash(1195)], [entry(2)], 1195, 2, '11.93'],
    ['split, cash up', [card(1000), cash(195)], [entry(2)], 1195, 2, '11.93'],
    ['cash due written off against card', [card(998)], [entry(-2, 'card')], 998, -2, '10.00'],
    ['two rounded cash legs', [cash(500), cash(695, 'other')], [entry(1), entry(-2, 'other')], 1195, -1, '11.96'],
    ['sum just below increment', [cash(50), cash(50, 'other')], [entry(2), entry(2, 'other')], 100, 4, '0.96'],
    ['opposite entries cancel', [cash(50), cash(50, 'other')], [entry(4), entry(-4, 'other')], 100, 0, '1.00'],
    ['positive increment less one', [cash(100)], [entry(4)], 100, 4, '0.96'],
    ['negative increment less one', [cash(100)], [entry(-4)], 100, -4, '1.04'],
  ] satisfies Array<[string, OrderCreatePayload['payments'], NonNullable<OrderCreatePayload['cashRoundings']>, number, number, string]>)
  ('%s: captures the exact total and keeps the till figures', (_name, payments, cashRoundings, totalMinor, sum, exact) => {
    const result = planOrderCreate({ ...payload, payments, cashRoundings, totalMinor }, { ...ctx, region })
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.paymentAmount).toBe(exact)
    const metadata = result.plan.draftOrder.metadata
    expect(metadata).toMatchObject({ tally_cash_roundings: cashRoundings, tally_payments: payments,
      tally_pos_totals: { settlement: { totalMinor, cashRoundingMinor: sum } } })
    expect((metadata.tally_cash_roundings as typeof cashRoundings)[0]).not.toBe(cashRoundings[0])
  })

  it('does not change the plan without entries even when the region offers rounding', () => {
    const original = planOrderCreate(payload, ctx)
    expect(planOrderCreate(payload, { ...ctx, region })).toStrictEqual(original)
    expect(planOrderCreate({ ...payload, cashRoundings: [] }, { ...ctx, region })).toStrictEqual(original)
  })

  it.each([
    [[entry(1, 'other')], 'cashRoundings[0].paymentId'],
    [[entry(1), entry(-1)], 'cashRoundings[1].paymentId'],
    [[entry(2)], 'exact total is negative'],
  ] as Array<[NonNullable<OrderCreatePayload['cashRoundings']>, string]>)('rejects %j naming %s', (cashRoundings, reason) => {
    expect(planOrderCreate({ ...payload, payments: [cash(1)], totalMinor: 1, cashRoundings }, { ...ctx, region }))
      .toEqual({ ok: false, rejection: { code: 'cash_rounding_invalid', message: expect.stringContaining(reason) } })
  })

  it.each([
    [[entry(5)], 'cashRoundings[0].minor: magnitude'], [[entry(-5)], 'cashRoundings[0].minor: magnitude'],
    [[entry(3), entry(3, 'other')], 'cashRoundings: sum magnitude'],
    [[entry(-3), entry(-3, 'other')], 'cashRoundings: sum magnitude'],
    [[entry(2), entry(3, 'other')], 'cashRoundings: sum magnitude'],
  ] as Array<[NonNullable<OrderCreatePayload['cashRoundings']>, string]>)('refuses %j against the region increment', (cashRoundings, reason) => {
    expect(planOrderCreate({ ...payload, payments: [cash(1), cash(1, 'other')], totalMinor: 2, cashRoundings }, { ...ctx, region }))
      .toEqual({ ok: false, rejection: { code: 'store_configuration', message: `Invalid ${reason} must be less than the region's increment of 5` } })
  })

  it.each([
    ['EUR', undefined], ['EUR', ''], ['EUR', '0.07'], ['EUR', '0.1'], ['EUR', '0.5'], ['EUR', 0.05], ['JPY', '0.05'],
    ['JPY', '1'],
  ] as const)('region %s with increment %p refuses entries only', (currency, value) => {
    const sale = { ...payload, currency }, original = { ...ctx, region: { ...ctx.region, currency_code: currency } }
    const context = { ...ctx, region: { ...original.region, metadata: { tally_cash_rounding_increment: value } } }
    expect(planOrderCreate({ ...sale, cashRoundings: [entry(-2, 'payment_1')] }, context)).toEqual({ ok: false,
      rejection: { code: 'store_configuration', message: "the store's region offers no cash rounding" } })
    expect(planOrderCreate(sale, context)).toStrictEqual(planOrderCreate(sale, original))
    expect(planOrderCreate(sale, context).ok).toBe(true)
  })
})

describe('customer_ignored (#136)', () => {
  it('warns customer_ignored with the till\'s id when the order has no customer', () => {
    for (const orderCustomerId of [null, undefined, '']) {
      expect(customerWarnings('cus_unknown', orderCustomerId)).toEqual([{ code: 'customer_ignored', customerId: 'cus_unknown' }])
    }
  })

  it('warns customer_ignored when the order is linked to a different customer', () => {
    expect(customerWarnings('cus_unknown', 'cus_guest')).toEqual([{ code: 'customer_ignored', customerId: 'cus_unknown' }])
  })

  it('has no warning when the order is linked to the till\'s customer', () => {
    expect(customerWarnings('cus_live', 'cus_live')).toEqual([])
  })

  it('has no warning when the till sent no customerId', () => {
    expect(customerWarnings(undefined, 'cus_guest')).toEqual([])
  })
})

it('produces the exact EUR tax-inclusive draft plan without mutating its inputs', () => {
  const before = JSON.stringify({ payload, ctx })
  const result = planOrderCreate(payload, ctx)
  const address = { ...ctx.location.address, country_code: 'es' }
  expect(result).toEqual({
    ok: true,
    plan: {
      currencyCode: 'eur', decimals: 2, locationId: 'location_1', paymentAmount: '17.05',
      draftOrder: {
        status: 'draft', is_draft_order: true, region_id: 'region_1', sales_channel_id: 'channel_1', currency_code: 'eur',
        email: 'buyer@example.com', shipping_address: address, billing_address: address, no_notification: true,
        metadata: {
          tally_client_id: 'client_order', tally_created_at: '2026-09-23T10:00:00Z', tally_command_id: 'command_1',
          tally_payments: payload.payments, tally_register_id: 'register_1', tally_cashier_ref: 'cashier_1',
          tally_pos_totals: { v: 1, currency: 'EUR', exponent: 2,
            settlement: { subtotalMinor: 1409, discountMinor: 0, taxMinor: 296, totalMinor: 1705 } },
        },
        items: [
          { variant_id: 'variant_1', quantity: 2, unit_price: '8.50', is_tax_inclusive: true, metadata: { tally_line_uuid: 'line_1' } },
          { variant_id: 'variant_2', quantity: 1, unit_price: '0.05', is_tax_inclusive: true, metadata: { tally_line_uuid: 'line_2' } },
        ],
      },
    },
  })
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder.shipping_address).not.toBe(ctx.location.address)
  expect(result.plan.draftOrder.billing_address).not.toBe(ctx.location.address)
  expect(result.plan.draftOrder.metadata.tally_payments).toBe(payload.payments)
  expect(JSON.stringify({ payload, ctx })).toBe(before)
})

it('keeps tax-exclusive prices', () => {
  const result = planOrderCreate({ ...payload, pricesIncludeTax: false }, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder.items.map(item => item.is_tax_inclusive)).toEqual([false, false])
})

const itemsIn = (isTaxInclusive: boolean) => [
  { variant_id: 'variant_1', quantity: 2, unit_price: '8.50', is_tax_inclusive: isTaxInclusive, metadata: { tally_line_uuid: 'line_1' } },
  { variant_id: 'variant_2', quantity: 1, unit_price: '0.05', is_tax_inclusive: isTaxInclusive, metadata: { tally_line_uuid: 'line_2' } },
]

it.each([true, false])('keeps today\'s plan when no line carries taxInclusive (pricesIncludeTax %s)', pricesIncludeTax => {
  const input = { ...payload, pricesIncludeTax }
  expect(input.lines.some(line => 'taxInclusive' in line)).toBe(false)
  const result = planOrderCreate(input, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder.items).toStrictEqual(itemsIn(pricesIncludeTax))
  expect(result.plan.draftOrder.items.every(item => item.is_tax_inclusive === pricesIncludeTax)).toBe(true)
  const explicitUndefined = input.lines.map(line => ({ ...line, taxInclusive: undefined }))
  expect(planOrderCreate({ ...input, lines: explicitUndefined }, ctx)).toStrictEqual(result)
})

it('gives a taxInclusive false line its own mode in a tax-inclusive order, and the others the order\'s', () => {
  const lines = [payload.lines[0], { ...payload.lines[1], taxInclusive: false }, { ...payload.lines[0], clientLineId: 'line_3' }]
  const result = planOrderCreate({ ...payload, lines }, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  const [first, second] = itemsIn(true)
  expect(result.plan.draftOrder.items).toStrictEqual([
    first, { ...second, is_tax_inclusive: false }, { ...first, metadata: { tally_line_uuid: 'line_3' } },
  ])
})

it('gives a taxInclusive true line its own mode in a tax-exclusive order', () => {
  const lines = [{ ...payload.lines[0], taxInclusive: true }, payload.lines[1]]
  const result = planOrderCreate({ ...payload, pricesIncludeTax: false, lines }, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder.items.map(item => item.is_tax_inclusive)).toEqual([true, false])
  expect(result.plan.paymentAmount).toBe('17.05')
})

it.each([undefined, null, {}, { email: '' }])('omits email for customer %j', customer => {
  const result = planOrderCreate({ ...payload, customer }, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder).not.toHaveProperty('email')
})

it('omits absent register and cashier metadata', () => {
  const { registerId, cashierRef, ...withoutOptionalMetadata } = payload
  const result = planOrderCreate(withoutOptionalMetadata, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_register_id')
  expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_cashier_ref')
})

it('keeps present empty register and cashier metadata', () => {
  const result = planOrderCreate({ ...payload, registerId: '', cashierRef: '' }, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder.metadata).toMatchObject({ tally_register_id: '', tally_cashier_ref: '' })
})

it('rejects empty lines', () => {
  expect(planOrderCreate({ ...payload, lines: [] }, ctx)).toEqual({
    ok: false, rejection: { code: 'invalid_quantity', message: expect.stringContaining('lines') },
  })
})

const numericFields = [
  'lines[1].quantity', 'lines[1].unitPriceMinor', 'subtotalMinor', 'taxMinor', 'totalMinor',
  'payments[1].amountMinor', 'payments[1].tenderedMinor', 'payments[1].changeMinor',
]
describe.each(numericFields)('%s validation', field => {
  it.each([-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects %s and names the field', value => {
    const input: OrderCreatePayload = {
      ...payload, lines: payload.lines.map(line => ({ ...line })),
      payments: [payload.payments[0], { ...payload.payments[0] }],
    }
    if (field.startsWith('lines')) input.lines[1][field.split('.')[1]] = value
    else if (field.startsWith('payments')) input.payments[1][field.split('.')[1]] = value
    else input[field] = value
    expect(planOrderCreate(input, ctx)).toEqual({
      ok: false, rejection: { code: 'invalid_quantity', message: expect.stringContaining(field) },
    })
  })
})

it('rejects zero quantity', () => {
  const lines = [{ ...payload.lines[0], quantity: 0 }]
  expect(planOrderCreate({ ...payload, lines }, ctx)).toEqual({
    ok: false, rejection: { code: 'invalid_quantity', message: expect.stringContaining('lines[0].quantity') },
  })
})

it('accepts zero price, totals and payment amounts', () => {
  const result = planOrderCreate({
    ...payload, lines: [{ ...payload.lines[0], unitPriceMinor: 0 }], subtotalMinor: 0, taxMinor: 0, totalMinor: 0,
    payments: [{ ...payload.payments[0], amountMinor: 0, tenderedMinor: 0, changeMinor: 0 }],
  }, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.paymentAmount).toBe('0.00')
  expect(result.plan.draftOrder.items[0].unit_price).toBe('0.00')
})

it.each([
  ['currency mismatch', { ...payload, currency: 'USD' }, ctx],
  ['Intl rejection', { ...payload, currency: 'BOGUS' }, { ...ctx, region: { ...ctx.region, currency_code: 'BOGUS' } }],
  ['country outside region', payload, { ...ctx, location: { ...ctx.location, address: { country_code: 'US' } } }],
])('rejects unsupported currency: %s', (_name, input, context) => {
  expect(planOrderCreate(input as OrderCreatePayload, context as PlanContext)).toEqual({
    ok: false, rejection: { code: 'unsupported_currency', message: expect.any(String) },
  })
})

it.each([['JPY', 0, '1705', '850'], ['BHD', 3, '1.705', '0.850']] as const)(
  'plans %s with its currency exponent', (currency, decimals, paymentAmount, unitPrice) => {
    const result = planOrderCreate({ ...payload, currency }, { ...ctx, region: { ...ctx.region, currency_code: currency } })
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan).toMatchObject({ decimals, currencyCode: currency.toLowerCase(), paymentAmount })
    expect(result.plan.draftOrder.items[0].unit_price).toBe(unitPrice)
  }
)

it('lists all unknown variant ids', () => {
  const result = planOrderCreate(payload, { ...ctx, variants: {} })
  expect(result).toMatchObject({ ok: false, rejection: { code: 'unknown_variant' } })
  if (result.ok) throw new Error('Expected rejection')
  expect(result.rejection.message).toContain('variant_1')
  expect(result.rejection.message).toContain('variant_2')
})

it('does not treat inherited keys as known variant ids', () => {
  const lines = [{ ...payload.lines[0], variantId: 'toString' }]
  expect(planOrderCreate({ ...payload, lines }, ctx)).toMatchObject({ ok: false, rejection: { code: 'unknown_variant' } })
})

it.each([{ payments: [] }, { payments: [{ ...payload.payments[0], amountMinor: 1704, tenderedMinor: 2000, changeMinor: 296 }] }])(
  'rejects underpayment using amountMinor, including empty payments', ({ payments }) => {
    expect(planOrderCreate({ ...payload, payments }, ctx)).toMatchObject({ ok: false, rejection: { code: 'underpaid' } })
  }
)

it('rejects overpayment', () => {
  const payments = [{ ...payload.payments[0], amountMinor: 2000, tenderedMinor: 2000, changeMinor: 0 }]
  expect(planOrderCreate({ ...payload, payments }, ctx)).toMatchObject({ ok: false, rejection: { code: 'overpaid' } })
})

it.each([704, 705, 800])('sums multiple payments (1000 + %s)', amountMinor => {
  const payments: OrderCreatePayload['payments'] = [
    { clientPaymentId: 'p1', method: 'cash', amountMinor: 1000 },
    { clientPaymentId: 'p2', method: 'external', amountMinor, reference: 'receipt_2' },
  ]
  const result = planOrderCreate({ ...payload, payments }, ctx)
  if (amountMinor < 705) expect(result).toMatchObject({ ok: false, rejection: { code: 'underpaid' } })
  else if (amountMinor > 705) expect(result).toMatchObject({ ok: false, rejection: { code: 'overpaid' } })
  else {
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.paymentAmount).toBe('17.05')
    expect(result.plan.draftOrder.metadata.tally_payments).toEqual(payments)
  }
})

it('checks v10 cash change even when methodId names a platform provider', () => {
  const payment = { ...payload.payments[0], methodId: 'pp_system_default' }
  expect(planOrderCreate({ ...payload, payments: [payment] }, ctx, 10).ok).toBe(true)
  expect(planOrderCreate({ ...payload, payments: [{ ...payment, changeMinor: 294 }] }, ctx, 10)).toMatchObject({
    ok: false, rejection: { code: 'tender_mismatch' },
  })
})

it('planOrderCreate rejects a payment whose tenderedMinor minus changeMinor differs from amountMinor', () => {
  const payments: OrderCreatePayload['payments'] = [{ clientPaymentId: 'p1', method: 'cash', amountMinor: 3256, tenderedMinor: 4000, changeMinor: 700 }]
  expect(planOrderCreate({ ...payload, totalMinor: 3256, payments }, ctx)).toEqual({ ok: false, rejection: {
    code: 'tender_mismatch', message: 'Invalid payments[0]: tenderedMinor less changeMinor differs from amountMinor' } })
})

it('planOrderCreate rejects change without tenderedMinor', () => {
  const payments: OrderCreatePayload['payments'] = [{ clientPaymentId: 'p1', method: 'cash', amountMinor: 1705, changeMinor: 295 }]
  expect(planOrderCreate({ ...payload, payments }, ctx)).toEqual({ ok: false, rejection: {
    code: 'tender_mismatch', message: 'Invalid payments[0].changeMinor: change without tenderedMinor' } })
})

it('planOrderCreate rejects payments that exceed totalMinor', () => {
  const payments: OrderCreatePayload['payments'] = [
    { clientPaymentId: 'p1', method: 'cash', amountMinor: 1000, tenderedMinor: 1000 },
    { clientPaymentId: 'p2', method: 'external', amountMinor: 706, reference: 'card-1' },
  ]
  expect(planOrderCreate({ ...payload, payments }, ctx)).toEqual({ ok: false, rejection: {
    code: 'overpaid', message: 'Payment amounts exceed totalMinor' } })
})

it('planOrderCreate accepts a cash payment net of change and a split that sums to the total', () => {
  const payments: OrderCreatePayload['payments'] = [
    { clientPaymentId: 'p1', method: 'cash', amountMinor: 1205, tenderedMinor: 1500, changeMinor: 295 },
    { clientPaymentId: 'p2', method: 'external', amountMinor: 500, reference: 'card-1' },
  ]
  for (const sale of [payload, { ...payload, payments }]) {
    const result = planOrderCreate(sale, ctx)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.paymentAmount).toBe('17.05')
    expect(result.plan.draftOrder.metadata.tally_payments).toEqual(sale.payments)
  }
})

it.each([
  ['invalid_quantity', { ...payload, lines: [], currency: 'USD', payments: [] }],
  ['unsupported_currency', { ...payload, currency: 'USD', payments: [] }],
  ['unknown_variant', { ...payload, payments: [] }],
])('gives %s precedence over later failures', (code, input) => {
  expect(planOrderCreate(input as OrderCreatePayload, { ...ctx, variants: {} })).toMatchObject({ ok: false, rejection: { code } })
})

const shipping1 = { id: 's1', quantity: 2, requires_shipping: true }
const shipping2 = { id: 's2', quantity: 1, requires_shipping: true }
const digital1 = { id: 'd1', quantity: 3, requires_shipping: false }
const digital2 = { id: 'd2', quantity: 4, requires_shipping: false }
it.each([
  [[], []],
  [[shipping1, shipping2], [[{ id: 's1', quantity: 2 }, { id: 's2', quantity: 1 }]]],
  [[digital1, digital2], [[{ id: 'd1', quantity: 3 }, { id: 'd2', quantity: 4 }]]],
  [[digital1, shipping1, digital2, shipping2], [
    [{ id: 's1', quantity: 2 }, { id: 's2', quantity: 1 }],
    [{ id: 'd1', quantity: 3 }, { id: 'd2', quantity: 4 }],
  ]],
])('groups fulfillment items %j', (items, expected) => {
  expect(fulfillmentGroups(items as typeof shipping1[])).toEqual(expected)
})

it('has no warning for equal totals', () => {
  expect(totalWarnings(1705, 1705)).toEqual([])
})

it.each([1704, 1706])('warns for server total %s', serverMinor => {
  expect(totalWarnings(1705, serverMinor)).toEqual([{ code: 'total_mismatch', expectedMinor: 1705, serverMinor }])
})

describe('figures_mismatch (#133)', () => {
  const till = { subtotalMinor: 840, taxMinor: 160, discountMinor: 100 }

  it('has no warning when subtotal, tax and discount all equal', () => {
    expect(figuresWarnings(till, { ...till })).toEqual([])
  })

  it('lists each differing field once, in the order subtotalMinor, taxMinor, discountMinor, with the till and server values', () => {
    expect(figuresWarnings(till, { subtotalMinor: 841, taxMinor: 159, discountMinor: 99 })).toEqual([
      { code: 'figures_mismatch', fields: [
        { field: 'subtotalMinor', tillMinor: 840, serverMinor: 841 },
        { field: 'taxMinor', tillMinor: 160, serverMinor: 159 },
        { field: 'discountMinor', tillMinor: 100, serverMinor: 99 },
      ] },
    ])
  })

  it('leaves discountMinor out when no server discount is passed, even if the till sent one (v1–v3)', () => {
    expect(figuresWarnings(till, { subtotalMinor: 840, taxMinor: 160 })).toEqual([])
  })

  it.each([[840, 841], [841, 840]])('a one-unit difference is a mismatch: till %i, server %i', (tillMinor, serverMinor) => {
    expect(figuresWarnings({ ...till, subtotalMinor: tillMinor }, { ...till, subtotalMinor: serverMinor })).toEqual([
      { code: 'figures_mismatch', fields: [{ field: 'subtotalMinor', tillMinor, serverMinor }] },
    ])
  })
})

describe('version 2 discounts (ADR-062)', () => {
  const adjustment = (amount: string, inclusive: boolean) =>
    [{ amount, description: 'POS discount', is_tax_inclusive: inclusive }]

  it('leaves a discount-free plan exactly as version 1 planned it, with no adjustments key', () => {
    const result = planOrderCreate(payload, ctx)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.items).toStrictEqual(itemsIn(true))
    expect(result.plan.draftOrder.items.some(item => 'adjustments' in item)).toBe(false)
  })

  it('adds exactly one own-mode adjustment per discounted line and none elsewhere', () => {
    const lines = [
      { ...payload.lines[0], discountMinor: 150 }, { ...payload.lines[1], taxInclusive: false },
      { ...payload.lines[1], clientLineId: 'line_3', taxInclusive: false, discountMinor: 5 },
    ]
    const result = planOrderCreate({ ...payload, discountMinor: 155, lines }, ctx)
    if (!result.ok) throw new Error('Expected a plan')
    const [first, second] = itemsIn(true)
    expect(result.plan.draftOrder.items).toStrictEqual([
      { ...first, adjustments: adjustment('1.50', true) },
      { ...second, is_tax_inclusive: false },
      { ...second, is_tax_inclusive: false, metadata: { tally_line_uuid: 'line_3' }, adjustments: adjustment('0.05', false) },
    ])
  })

  it.each([[1700, true], [1701, false]])('allows a discount up to the line amount 850 × 2: %i', (discountMinor, ok) => {
    const lines = [{ ...payload.lines[0], discountMinor }, payload.lines[1]]
    expect(planOrderCreate({ ...payload, discountMinor, lines }, ctx)).toMatchObject(ok ? { ok: true } : {
      ok: false, rejection: { code: 'invalid_quantity', message: expect.stringContaining('lines[0].discountMinor') },
    })
  })

  it.each([0, -1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1])('rejects lines[0].discountMinor %s', discountMinor => {
    const lines = [{ ...payload.lines[0], discountMinor }]
    expect(planOrderCreate({ ...payload, lines }, ctx)).toEqual({
      ok: false, rejection: { code: 'invalid_quantity', message: 'Invalid lines[0].discountMinor' },
    })
  })
})

describe('order.create v4 (#147)', () => {
  const sale = { ...payload, discountMinor: 184, lines: [
    { ...payload.lines[0], quantity: 1, unitPriceMinor: 1000, discountMinor: 84 },
    { ...payload.lines[1], unitPriceMinor: 1000, taxInclusive: false, discountMinor: 100 },
  ] }

  it('v4 gives every discounted line one tax-exclusive POS discount adjustment of its net discountMinor, in either line mode', () => {
    const result = planOrderCreate(sale, ctx, 4)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.items.map(item => item.is_tax_inclusive)).toEqual([true, false])
    expect(result.plan.draftOrder.items.map(item => item.adjustments)).toEqual([
      [{ amount: '0.84', description: 'POS discount', is_tax_inclusive: false }],
      [{ amount: '1.00', description: 'POS discount', is_tax_inclusive: false }],
    ])
  })

  it('v3 keeps each line\'s own-mode adjustment', () => {
    const result = planOrderCreate(sale, ctx, 3)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.items.map(item => item.adjustments)).toEqual([
      [{ amount: '0.84', description: 'POS discount', is_tax_inclusive: true }],
      [{ amount: '1.00', description: 'POS discount', is_tax_inclusive: false }],
    ])
  })

  it('v4 records tally_pos_totals.discountBasis net; v3 records no discountBasis', () => {
    for (const version of [3, 4]) {
      const result = planOrderCreate(sale, ctx, version)
      if (!result.ok) throw new Error('Expected a plan')
      const totals = result.plan.draftOrder.metadata.tally_pos_totals
      if (version === 4) expect(totals).toHaveProperty('discountBasis', 'net')
      else expect(totals).not.toHaveProperty('discountBasis')
      expect(totals).toMatchObject({ settlement: { discountMinor: 184 } })
    }
  })
})

describe('tally_pos_totals metadata (ADR 0012)', () => {
  it('records v1, the payload currency and exponent, and settlement as sent, defaulting discountMinor to 0', () => {
    const result = planOrderCreate(payload, ctx)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.metadata.tally_pos_totals).toEqual({
      v: 1, currency: 'EUR', exponent: 2,
      settlement: { subtotalMinor: 1409, discountMinor: 0, taxMinor: 296, totalMinor: 1705 },
    })
  })

  it('records settlement.discountMinor from the payload when present', () => {
    const result = planOrderCreate({ ...payload, discountMinor: 155 }, ctx)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.metadata.tally_pos_totals).toMatchObject({ settlement: { discountMinor: 155 } })
  })
})

it('writes tally_pos_totals v2 with display and taxByRate as sent for version 3', () => {
  const input: OrderCreatePayloadV3 = { ...payload,
    display: { currency: 'EUR', exponent: 2, taxInclusive: true, subtotalMinor: 1705, discountMinor: 0,
      taxMinor: 296, totalMinor: 1705, orderDiscountMinor: 0, lines: [
        { clientLineId: 'line_2', amountMinor: 5, discounts: [] },
        { clientLineId: 'line_1', amountMinor: 1700, discounts: [{ discountId: 'd', label: 'Zero', amountMinor: 0 }] },
      ] },
    taxByRate: [{ ratePpm: 210000, code: 'VAT', netMinor: 1409, taxMinor: 296, grossMinor: 1705 }],
  }
  const before = JSON.stringify(input)
  const result = planOrderCreate(input, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  expect(JSON.stringify(result.plan.draftOrder.metadata.tally_pos_totals)).toBe(JSON.stringify({
    v: 2, currency: 'EUR', exponent: 2,
    settlement: { subtotalMinor: 1409, discountMinor: 0, taxMinor: 296, totalMinor: 1705 },
    display: input.display, taxByRate: input.taxByRate,
  }))
  const totals = result.plan.draftOrder.metadata.tally_pos_totals as OrderCreatePayloadV3
  expect(totals.display).not.toBe(input.display)
  expect(totals.display!.lines[1].discounts[0]).not.toBe(input.display!.lines[1].discounts[0])
  expect(totals.taxByRate![0]).not.toBe(input.taxByRate![0])
  expect(JSON.stringify(input)).toBe(before)
})

it('writes tally_pos_totals v1 byte-identical for v1, v2 and v3 without the fields', () => {
  for (const version of [1, 2, 3]) {
    const input = version === 2 ? { ...payload, discountMinor: 100, lines: [{ ...payload.lines[0], discountMinor: 100 }, payload.lines[1]] } : payload
    const result = planOrderCreate(input, ctx)
    if (!result.ok) throw new Error('Expected a plan')
    expect(JSON.stringify(result.plan.draftOrder.metadata.tally_pos_totals)).toBe(JSON.stringify({
      v: 1, currency: 'EUR', exponent: 2,
      settlement: { subtotalMinor: 1409, discountMinor: version === 2 ? 100 : 0, taxMinor: 296, totalMinor: 1705 },
    }))
    expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_session_id')
    expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_customer_id')
    expect(result.plan.draftOrder).not.toHaveProperty('customer_id')
  }
})

it.each([undefined, '12345678-1234-1234-1234-123456789012', 'unknown-session'])('stores sessionId only when present: %s', sessionId => {
  const input: OrderCreatePayloadV3 = { ...payload, ...(sessionId === undefined ? {} : { sessionId }) }
  const result = planOrderCreate(input, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  if (sessionId === undefined) expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_session_id')
  else expect(result.plan.draftOrder.metadata.tally_session_id).toBe(sessionId)
})

it.each(['buyer@example.com', undefined])('a found customer sets customer_id and no email, so Medusa keeps the picked customer', email => {
  const input: OrderCreatePayloadV3 = { ...payload, customer: { customerId: 'customer_1', ...(email ? { email } : {}) } }
  const result = planOrderCreate(input, { ...ctx, customer: { id: 'customer_1' } })
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder.customer_id).toBe('customer_1')
  expect(result.plan.draftOrder.metadata.tally_customer_id).toBe('customer_1')
  expect(result.plan.draftOrder).not.toHaveProperty('email')
})

describe('tally_customer_email (found customer)', () => {
  it('records the typed email when a found customer is attached', () => {
    const input: OrderCreatePayloadV3 = { ...payload, customer: { customerId: 'customer_1', email: 'Typed@Example.com' } }
    const result = planOrderCreate(input, { ...ctx, customer: { id: 'customer_1' } }, 3)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder.customer_id).toBe('customer_1')
    expect(result.plan.draftOrder).not.toHaveProperty('email')
    expect(result.plan.draftOrder.metadata.tally_customer_email).toBe('Typed@Example.com')
  })

  it('records no tally_customer_email when no customer was found; the email goes on the order instead', () => {
    const input: OrderCreatePayloadV3 = { ...payload, customer: { customerId: 'unknown', email: 'typed@example.com' } }
    const result = planOrderCreate(input, ctx, 3)
    if (!result.ok) throw new Error('Expected a plan')
    expect(result.plan.draftOrder).not.toHaveProperty('customer_id')
    expect(result.plan.draftOrder.email).toBe('typed@example.com')
    expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_customer_email')
  })

  it('records no tally_customer_email when the till sent no email or an empty one', () => {
    for (const email of [undefined, '']) {
      const input: OrderCreatePayloadV3 = { ...payload, customer: { customerId: 'customer_1', ...(email === undefined ? {} : { email }) } }
      const result = planOrderCreate(input, { ...ctx, customer: { id: 'customer_1' } }, 3)
      if (!result.ok) throw new Error('Expected a plan')
      expect(result.plan.draftOrder.customer_id).toBe('customer_1')
      expect(result.plan.draftOrder).not.toHaveProperty('email')
      expect(result.plan.draftOrder.metadata).not.toHaveProperty('tally_customer_email')
    }
  })
})

it("an unknown customer keeps the till's email and sets no customer_id", () => {
  const input: OrderCreatePayloadV3 = { ...payload, customer: { customerId: 'unknown', email: 'buyer@example.com' } }
  const result = planOrderCreate(input, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder.email).toBe('buyer@example.com')
  expect(result.plan.draftOrder).not.toHaveProperty('customer_id')
  expect(result.plan.draftOrder.metadata.tally_customer_id).toBe('unknown')
})

it('accepts an unknown customerId without linking it', () => {
  const input: OrderCreatePayloadV3 = { ...payload, customer: { customerId: 'unknown' } }
  const result = planOrderCreate(input, ctx)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder).not.toHaveProperty('customer_id')
  expect(result.plan.draftOrder.metadata.tally_customer_id).toBe('unknown')
})

it('keeps the v3 plan without customerId byte-identical', () => {
  const input: OrderCreatePayloadV3 = { ...payload }
  const address = { ...ctx.location.address, country_code: 'es' }
  expect(JSON.stringify(planOrderCreate(input, ctx))).toBe(JSON.stringify({ ok: true, plan: {
    currencyCode: 'eur', decimals: 2, locationId: 'location_1', paymentAmount: '17.05', draftOrder: {
      status: 'draft', is_draft_order: true, region_id: 'region_1', sales_channel_id: 'channel_1', currency_code: 'eur',
      email: 'buyer@example.com', shipping_address: address, billing_address: address, no_notification: true,
      metadata: { tally_client_id: 'client_order', tally_created_at: '2026-09-23T10:00:00Z', tally_command_id: 'command_1',
        tally_payments: payload.payments, tally_register_id: 'register_1', tally_cashier_ref: 'cashier_1',
        tally_pos_totals: { v: 1, currency: 'EUR', exponent: 2,
          settlement: { subtotalMinor: 1409, discountMinor: 0, taxMinor: 296, totalMinor: 1705 } },
      }, items: itemsIn(true),
    },
  } }))
})

it('v5: a fee becomes a non-discountable, non-shipping variant-less item and shipping a shipping method, with their uuids in metadata', () => {
  const sale = { ...payload,
    fees: [{ clientFeeId: 'fee_1', name: 'Bag', amountMinor: 20, taxStatus: 'taxable' as const, taxMinor: 3 }],
    shipping: [{ clientShippingId: 'shipping_1', name: 'Delivery', amountMinor: 500, taxStatus: 'taxable' as const,
      taxMinor: 80, methodId: 'flat_rate' }],
  }
  const before = structuredClone(sale)
  const result = planOrderCreate(sale, ctx, 5)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder.items).toHaveLength(3)
  expect(result.plan.draftOrder.items[2]).toEqual({
    title: 'Bag', quantity: 1, unit_price: '0.20', is_tax_inclusive: true,
    requires_shipping: false, is_discountable: false, metadata: { tally_fee_uuid: 'fee_1' },
  })
  expect(result.plan.draftOrder.shipping_methods).toEqual([{
    name: 'Delivery', amount: '5.00', is_tax_inclusive: true,
    metadata: { tally_shipping_uuid: 'shipping_1', tally_method_id: 'flat_rate' },
  }])
  const totals = result.plan.draftOrder.metadata.tally_pos_totals as { settlement: unknown; charges: unknown }
  expect(totals).toMatchObject({
    settlement: { subtotalMinor: sale.subtotalMinor, discountMinor: 0, taxMinor: sale.taxMinor, totalMinor: sale.totalMinor },
    charges: { fees: sale.fees, shipping: sale.shipping },
  })
  sale.fees[0].name = 'Changed'
  sale.shipping[0].amountMinor = 900
  expect(totals.charges).toEqual({ fees: before.fees, shipping: before.shipping })
})

it("row 315 U1: a charge's own amountIncludesTax sets its is_tax_inclusive; absent or equal keeps the order's", () => {
  const charge = { name: 'Bag', amountMinor: 119, taxStatus: 'taxable' as const, taxMinor: 19 }
  const sale = { ...payload, pricesIncludeTax: false, fees: [
    { ...charge, clientFeeId: 'A', amountIncludesTax: true },
    { ...charge, clientFeeId: 'B', amountIncludesTax: false },
    { ...charge, clientFeeId: 'C' },
  ], shipping: [{ ...charge, clientShippingId: 'delivery', name: 'Delivery', amountIncludesTax: true }] }
  const exclusive = planOrderCreate(sale, ctx, 5)
  if (!exclusive.ok) throw new Error('Expected a plan')
  expect(exclusive.plan.draftOrder.items.slice(sale.lines.length).map(item => item.is_tax_inclusive)).toEqual([true, false, false])
  expect(exclusive.plan.draftOrder.shipping_methods).toEqual([expect.objectContaining({ is_tax_inclusive: true })])
  const inclusiveSale = { ...sale, pricesIncludeTax: true, shipping: [{ ...sale.shipping[0], amountIncludesTax: false }] }
  const inclusive = planOrderCreate(inclusiveSale, ctx, 5)
  if (!inclusive.ok) throw new Error('Expected a plan')
  expect(inclusive.plan.draftOrder.shipping_methods).toEqual([expect.objectContaining({ is_tax_inclusive: false })])
})

it('v5: a custom line becomes a variant-less item titled custom.name, with its discount adjustment, and is not an unknown variant', () => {
  const sale = { ...payload, discountMinor: 50, lines: [{
    clientLineId: 'custom_1', title: 'Ignored title', quantity: 2, unitPriceMinor: 300, discountMinor: 50,
    custom: { name: 'Gift wrap', sku: 'WRAP', taxStatus: 'taxable' },
  }] } as unknown as OrderCreatePayload
  const result = planOrderCreate(sale, { ...ctx, variants: {} }, 5)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('Expected a plan')
  expect(result.plan.draftOrder.items).toEqual([{
    title: 'Gift wrap', variant_sku: 'WRAP', quantity: 2, unit_price: '3.00', is_tax_inclusive: true,
    requires_shipping: false, metadata: { tally_line_uuid: 'custom_1' },
    adjustments: [{ amount: '0.50', description: 'POS discount', is_tax_inclusive: false }],
  }])
  expect(result.plan.draftOrder.metadata.tally_pos_totals).not.toHaveProperty('charges')
  expect(fulfillmentGroups(result.plan.draftOrder.items.map((item, i) => ({
    id: String(i), quantity: item.quantity, requires_shipping: item.requires_shipping!,
  })))).toEqual([[{ id: '0', quantity: 2 }]])
})

describe('order.create v6 and v7 (ADR 0024)', () => {
  const plan = (sale: OrderCreatePayload, version: number) => {
    const result = planOrderCreate(sale, ctx, version)
    if (!result.ok) throw new Error('Expected a plan')
    return result.plan
  }

  it('v7 puts the note on the draft order metadata as tally_note; without a note there is no tally_note key', () => {
    expect(plan({ ...payload, note: 'Gift wrap, please' }, 7).draftOrder.metadata.tally_note).toBe('Gift wrap, please')
    expect(plan(payload, 7).draftOrder.metadata).not.toHaveProperty('tally_note')
    expect(plan(payload, 5).draftOrder.metadata).not.toHaveProperty('tally_note')
  })

  it('v6 keeps a line\'s recorded fields, as copies, on its item metadata beside tally_line_uuid, and prices it as before', () => {
    const sale = { ...payload, lines: [{ ...payload.lines[0], regularUnitPriceMinor: 900,
      attributes: { Size: 'M', Colour: 'Blue' }, anyAttributes: ['Colour'] }, payload.lines[1]] }
    const items = plan(sale, 6).draftOrder.items
    expect(items[0].metadata).toEqual({ tally_line_uuid: 'line_1', tally_regular_unit_price_minor: 900,
      tally_attributes: { Size: 'M', Colour: 'Blue' }, tally_any_attributes: ['Colour'] })
    expect(items[1].metadata).toEqual({ tally_line_uuid: 'line_2' })
    const { metadata: _, ...priced } = items[0]
    const { metadata: __, ...before } = plan(payload, 5).draftOrder.items[0]
    expect(priced).toEqual(before)
    sale.lines[0].attributes!.Size = 'L'
    sale.lines[0].anyAttributes!.push('Size')
    expect(items[0].metadata).toMatchObject({ tally_attributes: { Size: 'M' }, tally_any_attributes: ['Colour'] })
  })

  it.each([6, 7])('a v%i plan with a fee and shipping has the same items and shipping methods as the same payload at v5', version => {
    const sale = { ...payload,
      fees: [{ clientFeeId: 'fee_1', name: 'Bag', amountMinor: 20, taxStatus: 'taxable' as const, taxMinor: 3 }],
      shipping: [{ clientShippingId: 'shipping_1', name: 'Delivery', amountMinor: 500, taxStatus: 'taxable' as const, taxMinor: 80 }],
    }
    const v5 = plan(sale, 5).draftOrder, later = plan({ ...sale, ...(version === 7 ? { note: 'n' } : {}) }, version).draftOrder
    expect(v5.items).toHaveLength(3)
    expect(later.items).toEqual(v5.items)
    expect(later.shipping_methods).toEqual(v5.shipping_methods)
    expect(later.metadata.tally_pos_totals).toEqual(v5.metadata.tally_pos_totals)
  })
})

it.each(['fees', 'shipping'])('v5: validates integer amounts on %s', field => {
  for (const amountMinor of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const result = planOrderCreate({ ...payload, [field]: [{ amountMinor }] }, ctx, 5)
    expect(result).toEqual({ ok: false, rejection: { code: 'invalid_quantity', message: `Invalid ${field}[0].amountMinor` } })
  }
})
