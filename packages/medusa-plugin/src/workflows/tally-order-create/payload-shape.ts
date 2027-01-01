import type { CommandEnvelope, OrderCreateCouponLine, OrderCreateLine, OrderCreateMeta, OrderCreatePayment, OrderCreateTaxId } from '@tallyui/core' with { 'resolution-mode': 'import' }
import type { OrderCreatePayloadV3 } from './fiscal-figures'
import type { OrderCreateFee, OrderCreateShipping, OrderCreateCustomLine } from './v5'

// The most validation errors a rejection lists (ADR 0004).
export const MAX_PAYLOAD_ERRORS = 10

// The fields of each order.create version (ruling 17): @tallyui/core 2.0.0 OrderCreatePayload, OrderCreateLine and
// OrderCreatePayment (src/types/commands.ts, v2) and OrderCreatePayloadV3 (@tallyui/core's OrderCreatePayload, aliased in
// fiscal-figures.ts). Each value is
// the version that added the field; Record<keyof T, number> makes tsc refuse a missing or an extra field.
const since = <T>(fields: Record<keyof T, number>) => new Map<string, number>(Object.entries(fields))
// Versions 6 and 7 (@tallyui/core 3.17.0, ADR 0024): coupons and the recorded line fields at 6, the note at 7.
// Version 8 declares taxAddress (always refused) and customer addresses (accepted without taxAddress from version 11).
// Version 10 accepts the payment's methodId; version 12 accepts the line's sku, the customer's taxIds and meta as informational fields.
const TOP_FIELDS = since<OrderCreatePayloadV3 & { fees?: OrderCreateFee[]; shipping?: OrderCreateShipping[] }>({ clientOrderId: 1, createdAt: 1, currency: 1, pricesIncludeTax: 1, lines: 1,
  subtotalMinor: 1, taxMinor: 1, totalMinor: 1, payments: 1, customer: 1, registerId: 1, cashierRef: 1, locationId: 1,
  discountMinor: 2, display: 3, taxByRate: 3, sessionId: 3, fees: 5, shipping: 5, coupons: 6, note: 7, taxAddress: 8, meta: 12,
  // @tallyui/core 5.5.0/5.9.0 gate tax exemption per sale and its reason on capabilities; Infinity keeps both unknown at any version since this plugin declares neither taxExempt nor taxExemptReason.
  taxExempt: Infinity, taxExemptReason: Infinity,
  // @tallyui/core 6.33.0 adds cashierCheckId at order.create 15; this plugin does not accept version 15, so the field stays unknown at any version.
  cashierCheckId: Infinity,
  // ADR-094 gates cash roundings on the cashRounding capability, not the order.create version.
  cashRoundings: 1 })
const ROUNDING_FIELDS = since<NonNullable<OrderCreatePayloadV3['cashRoundings']>[number]>({ paymentId: 1, minor: 1 })
const COUPON_LINE_FIELDS = since<OrderCreateCouponLine>({ clientLineId: 9, discountMinor: 9, discountTaxMinor: 9 })
const LINE_FIELDS = since<OrderCreateLine & { custom?: OrderCreateCustomLine }>({ clientLineId: 1, variantId: 1, title: 1, quantity: 1, unitPriceMinor: 1,
  taxInclusive: 1, discountMinor: 2, custom: 5, regularUnitPriceMinor: 6, attributes: 6, anyAttributes: 6, sku: 12 })
// @tallyui/core's ORDER_NOTE_MAX (TallyUI ADR-083), in UTF-16 units; kept here because the plugin imports core as types only.
export const ORDER_NOTE_MAX = 1000
// @tallyui/core ORDER_META_MAX, in entries.
const ORDER_META_MAX = 50
// @tallyui/core ORDER_META_KEY_MAX, in UTF-16 units.
const ORDER_META_KEY_MAX = 255
// @tallyui/core ORDER_TAX_IDS_MAX, in entries.
const ORDER_TAX_IDS_MAX = 10
// @tallyui/core ORDER_TAX_ID_TYPE_MAX, in UTF-16 units.
const ORDER_TAX_ID_TYPE_MAX = 32
// @tallyui/core ORDER_TAX_ID_VALUE_MAX, in UTF-16 units.
const ORDER_TAX_ID_VALUE_MAX = 64
// @tallyui/core ORDER_LINE_SKU_MAX, in UTF-16 units.
const ORDER_LINE_SKU_MAX = 100
const META_FIELDS = since<OrderCreateMeta>({ key: 12, value: 12 })
const TAX_ID_FIELDS = since<OrderCreateTaxId>({ type: 12, value: 12, country: 12 })
// Mirrors @tallyui/core's server shape check; the plugin imports core as types only.
const MAX_CASH_ROUNDINGS = 16
// In u mode a valid surrogate pair is one code point, so only an unpaired surrogate matches.
export const LONE_SURROGATE = /\p{Cs}/u
// Like cashRoundings, TallyUI gates amountIncludesTax on a capability (chargeTaxMode), not the order.create version.
const FEE_FIELDS = since<OrderCreateFee>({ clientFeeId: 5, name: 5, amountMinor: 5, amountIncludesTax: 5, taxStatus: 5, taxClass: 5, taxMinor: 5 })
const SHIPPING_FIELDS = since<OrderCreateShipping>({ clientShippingId: 5, name: 5, amountMinor: 5, amountIncludesTax: 5, taxStatus: 5, taxClass: 5, taxMinor: 5, methodId: 5 })
const CUSTOM_FIELDS = since<OrderCreateCustomLine>({ name: 5, sku: 5, taxClass: 5, taxStatus: 5 })
// TallyUI adds noSession after order.create 17. This plugin does not accept it, so it stays unknown at every version.
const PAYMENT_FIELDS = since<OrderCreatePayment>({ clientPaymentId: 1, method: 1, amountMinor: 1, tenderedMinor: 1,
  changeMinor: 1, reference: 1, methodId: 10, sessionId: 17, noSession: Infinity })
const CUSTOMER_FIELDS = since<NonNullable<OrderCreatePayloadV3['customer']>>({ email: 1, customerId: 3, billing: 8, shipping: 8, taxIds: 12 })
const ADDRESS_FIELDS = since<NonNullable<NonNullable<OrderCreatePayloadV3['customer']>['billing']>>({ firstName: 11, lastName: 11,
  company: 11, address1: 11, address2: 11, city: 11, state: 11, postcode: 11, country: 11, phone: 11 })
// The envelope's own fields, for every command type; satisfies makes tsc refuse a missing or an extra field.
const ENVELOPE_FIELDS = Object.keys({ id: true, type: true, version: true, payload: true, createdAt: true, deviceId: true,
  attempt: true } satisfies Record<keyof CommandEnvelope, true>)
/** Envelope fields CommandEnvelope doesn't declare, e.g. ['envelope.priority: unknown field for order.create version 1']. */
export const envelopeErrors = (envelope: CommandEnvelope<unknown>) => Object.keys(envelope).filter(key => !ENVELOPE_FIELDS.includes(key))
  .map(key => `envelope.${key}: unknown field for ${envelope.type} version ${envelope.version}`)

/** Shape errors of an order.create payload, e.g. ['payload.lines: expected a non-empty array',
 * 'payload.payments[0].method: expected a string']; [] when the shape is valid. Checks presence, types, fields unknown to
 * `version`, string bounds and NUL (numbers are finite numbers; value ranges are the planner's job). `version`
 * defaults to the latest; a field a later version declares is named with that version ('payload.display: requires version 3'). */
export function payloadShapeErrors(payload: unknown, version = 3): string[] {
  const errors: string[] = []
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
  const check = (valid: boolean, path: string, expected: string) => {
    if (!valid && errors.length < MAX_PAYLOAD_ERRORS) errors.push(`payload.${path}: expected ${expected}`)
  }
  const known = (value: Record<string, unknown>, fields: Map<string, number>, prefix: string) => {
    for (const key of Object.keys(value)) {
      const added = fields.get(key) ?? Infinity
      if (added > version && errors.length < MAX_PAYLOAD_ERRORS) errors.push(`payload.${prefix}${key}: ${added === Infinity
        ? `unknown field for order.create version ${version}` : `requires version ${added}`}`)
      if (version >= 8 && fields === TOP_FIELDS && key === 'taxAddress' && errors.length < MAX_PAYLOAD_ERRORS) {
        errors.push("payload.taxAddress: this store does not tax by the customer's address")
      }
    }
    if (version >= 8 && version < 11 && fields === CUSTOMER_FIELDS) {
      for (const key of ['billing', 'shipping']) {
        if (Object.prototype.hasOwnProperty.call(value, key) && errors.length < MAX_PAYLOAD_ERRORS) errors.push(`payload.customer.${key}: this store does not take the customer's address`)
      }
    }
  }
  const number = (value: unknown, path: string) =>
    check(typeof value === 'number' && Number.isFinite(value), path, 'a finite number')
  // Discounts (ADR-062) are checked here, values included, when present.
  const discount = (value: unknown, path: string): bigint => {
    const valid = value === undefined || (Number.isSafeInteger(value) && (value as number) > 0)
    check(valid, path, 'a positive safe integer')
    return valid && value !== undefined ? BigInt(value as number) : 0n
  }
  if (!object(payload)) return ['payload: expected an object']
  known(payload, TOP_FIELDS, '')
  check(typeof payload.clientOrderId === 'string' && payload.clientOrderId.length > 0, 'clientOrderId', 'a non-empty string')
  for (const field of ['createdAt', 'currency']) check(typeof payload[field] === 'string', field, 'a string')
  check(typeof payload.pricesIncludeTax === 'boolean', 'pricesIncludeTax', 'a boolean')
  for (const field of ['lines', 'payments']) {
    const items = payload[field]
    const isLines = field === 'lines'
    check(Array.isArray(items) && (!isLines || items.length > 0), field, isLines ? 'a non-empty array' : 'an array')
    if (!Array.isArray(items)) continue
    for (const [index, item] of items.entries()) {
      if (errors.length === MAX_PAYLOAD_ERRORS) break
      const path = `${field}[${index}]`
      check(object(item), path, 'an object')
      if (!object(item)) continue
      known(item, isLines ? LINE_FIELDS : PAYMENT_FIELDS, `${path}.`)
      if (isLines && item.custom !== undefined) check(!('variantId' in item), `${path}.variantId`, 'no variantId on a custom line')
      for (const key of isLines ? ['clientLineId', ...(item.custom === undefined ? ['variantId'] : [])] : ['clientPaymentId', 'method']) {
        check(typeof item[key] === 'string', `${path}.${key}`, 'a string')
      }
      if (!isLines && version >= 10 && item.methodId !== undefined) {
        check(typeof item.methodId === 'string' && item.methodId.length > 0, `${path}.methodId`, 'a non-empty string')
      }
      if (!isLines && version >= 17 && item.sessionId !== undefined) {
        check(typeof item.sessionId === 'string' && item.sessionId.length > 0 && item.sessionId.length <= 36
          && !item.sessionId.includes('\0'), `${path}.sessionId`, 'a string of 1 to 36 characters without NUL')
      }
      const optionalString = isLines ? 'title' : 'reference'
      if (item[optionalString] !== undefined) {
        check(typeof item[optionalString] === 'string', `${path}.${optionalString}`, 'a string')
      }
      if (isLines && item.taxInclusive !== undefined) {
        check(typeof item.taxInclusive === 'boolean', `${path}.taxInclusive`, 'a boolean')
      }
      // Version 6's recorded line fields (ADR 0024); attribute value bounds and NUL are payloadStringErrors' job.
      const { regularUnitPriceMinor: regular, attributes, anyAttributes }: Record<string, unknown> = isLines ? item : {}
      if (regular !== undefined) check(Number.isSafeInteger(regular) && (regular as number) >= 0, `${path}.regularUnitPriceMinor`, 'a non-negative safe integer')
      if (attributes !== undefined) check(object(attributes) && Object.values(attributes).every(value => typeof value === 'string'),
        `${path}.attributes`, 'an object of strings')
      if (anyAttributes !== undefined) check(Array.isArray(anyAttributes) && anyAttributes.every(name => typeof name === 'string'
        && object(attributes) && Object.prototype.hasOwnProperty.call(attributes, name)), `${path}.anyAttributes`, 'an array of names in attributes')
      for (const key of isLines ? ['quantity', 'unitPriceMinor'] : ['amountMinor']) number(item[key], `${path}.${key}`)
      if (!isLines) {
        for (const key of ['tenderedMinor', 'changeMinor']) {
          if (item[key] !== undefined) number(item[key], `${path}.${key}`)
        }
      }
    }
  }
  for (const field of ['fees', 'shipping', 'lines']) {
    const items = payload[field], custom = field === 'lines', id = field === 'fees' ? 'clientFeeId' : 'clientShippingId'
    if (!custom && items !== undefined) check(Array.isArray(items), field, 'an array')
    if (!Array.isArray(items)) continue
    const firstIds = new Map<string, number>()
    for (const [index, item] of items.entries()) {
      if (custom && item?.custom === undefined) continue
      const value = custom ? item.custom : item, path = `${field}[${index}]${custom ? '.custom' : ''}`
      check(object(value), path, 'an object')
      if (!object(value)) continue
      known(value, custom ? CUSTOM_FIELDS : field === 'fees' ? FEE_FIELDS : SHIPPING_FIELDS, `${path}.`)
      for (const key of ['name', 'taxClass', ...(custom ? ['sku'] : [id, ...(field === 'shipping' ? ['methodId'] : [])])]) {
        const required = key === 'name' || key === id
        if (required || value[key] !== undefined) check(typeof value[key] === 'string' && (!required || (value[key] as string).length > 0),
          `${path}.${key}`, required ? 'a non-empty string' : 'a string')
      }
      check(value.taxStatus === 'taxable' || value.taxStatus === 'none', `${path}.taxStatus`, "'taxable' or 'none'")
      if (custom) continue
      if (value.amountIncludesTax !== undefined) check(typeof value.amountIncludesTax === 'boolean', `${path}.amountIncludesTax`, 'a boolean')
      for (const key of ['amountMinor', 'taxMinor']) check(Number.isSafeInteger(value[key]) && (value[key] as number) >= 0, `${path}.${key}`, 'a non-negative safe integer')
      if (typeof value[id] !== 'string') continue
      const first = firstIds.get(value[id] as string)
      if (first !== undefined && first >= 0) check(false, `${path}.${id}`, `no duplicate of payload.${field}[${first}].${id}`)
      firstIds.set(value[id] as string, first === undefined ? index : -1)
    }
  }
  // One error per repeated clientLineId, at its second occurrence; -1 marks an id already reported.
  const firstLine = new Map<string, number>()
  for (const [index, line] of (Array.isArray(payload.lines) ? payload.lines : []).entries()) {
    if (!object(line) || typeof line.clientLineId !== 'string') continue
    const first = firstLine.get(line.clientLineId)
    if (first !== undefined && first >= 0) check(false, `lines[${index}].clientLineId`, `no duplicate of payload.lines[${first}].clientLineId`)
    firstLine.set(line.clientLineId, first === undefined ? index : -1)
  }
  for (const field of ['subtotalMinor', 'taxMinor', 'totalMinor']) number(payload[field], field)
  const lineDiscounts = (Array.isArray(payload.lines) ? payload.lines : [])
    .reduce((sum: bigint, line, index) => sum + (object(line) ? discount(line.discountMinor, `lines[${index}].discountMinor`) : 0n), 0n)
  const orderDiscount = discount(payload.discountMinor, 'discountMinor')
  if (errors.length === 0) check(orderDiscount === lineDiscounts, 'discountMinor', 'the sum of payload.lines[].discountMinor')
  if (payload.customer !== undefined && payload.customer !== null) {
    check(object(payload.customer), 'customer', 'an object')
    if (object(payload.customer)) {
      known(payload.customer, CUSTOMER_FIELDS, 'customer.')
      if (version >= 11) for (const kind of ['billing', 'shipping']) {
        if (!(kind in payload.customer)) continue
        const address = payload.customer[kind], path = `customer.${kind}`
        check(object(address), path, 'an object')
        if (!object(address)) continue
        known(address, ADDRESS_FIELDS, `${path}.`)
        for (const [key, text] of Object.entries(address)) check(typeof text === 'string', `${path}.${key}`, 'a string')
      }
    }
    if (object(payload.customer) && payload.customer.email !== undefined) {
      check(typeof payload.customer.email === 'string', 'customer.email', 'a string')
    }
    if (object(payload.customer) && payload.customer.customerId !== undefined) {
      const id = payload.customer.customerId
      check(typeof id === 'string' && id.length > 0 && id.length <= 64, 'customer.customerId', 'a string of at most 64 characters')
    }
  }
  if (payload.sessionId !== undefined) {
    check(typeof payload.sessionId === 'string' && payload.sessionId.length > 0 && payload.sessionId.length <= 36,
      'sessionId', 'a string of at most 36 characters')
  }
  for (const field of ['registerId', 'cashierRef', 'locationId']) {
    if (payload[field] !== undefined) check(typeof payload[field] === 'string', field, 'a string')
  }
  if (payload.coupons !== undefined) check(Array.isArray(payload.coupons), 'coupons', 'an array')
  if (Array.isArray(payload.coupons)) for (const [index, coupon] of payload.coupons.entries()) {
    if (errors.length === MAX_PAYLOAD_ERRORS) break
    const path = `coupons[${index}]`
    if (version < 9) {
      if (object(coupon) && Object.prototype.hasOwnProperty.call(coupon, 'lines')) errors.push(`payload.${path}.lines: requires version 9`)
      continue
    }
    check(object(coupon), path, 'an object')
    if (!object(coupon)) continue
    let validAmounts = true
    for (const key of ['discountMinor', 'discountTaxMinor'] as const) {
      const amount = coupon[key]
      const valid = typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0
      check(valid, `${path}.${key}`, 'a non-negative safe integer')
      if (!valid) validAmounts = false
    }
    check(Array.isArray(coupon.lines), `${path}.lines`, 'an array')
    if (!Array.isArray(coupon.lines)) continue
    const firstShare = new Map<string, number>()
    const sums = { discountMinor: 0, discountTaxMinor: 0 }
    for (const [at, share] of coupon.lines.entries()) {
      if (errors.length === MAX_PAYLOAD_ERRORS) break
      const prefix = `${path}.lines[${at}]`
      check(object(share), prefix, 'an object')
      if (!object(share)) { validAmounts = false; continue }
      known(share, COUPON_LINE_FIELDS, `${prefix}.`)
      const id = share.clientLineId
      check(typeof id === 'string' && firstLine.has(id), `${prefix}.clientLineId`, 'a clientLineId of payload.lines')
      if (typeof id === 'string') {
        const first = firstShare.get(id)
        if (first !== undefined && first >= 0) check(false, `${prefix}.clientLineId`, `no duplicate of payload.${path}.lines[${first}].clientLineId`)
        firstShare.set(id, first === undefined ? at : -1)
      }
      for (const key of ['discountMinor', 'discountTaxMinor'] as const) {
        const amount = share[key]
        const valid = typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 0
        check(valid, `${prefix}.${key}`, 'a non-negative safe integer')
        if (valid) sums[key] += amount
        else validAmounts = false
      }
    }
    if (validAmounts)
      check(sums.discountMinor === coupon.discountMinor && sums.discountTaxMinor === coupon.discountTaxMinor,
        `${path}.lines`, "shares summing to the coupon's discountMinor and discountTaxMinor")
  }
  if (payload.cashRoundings !== undefined) {
    const entries = payload.cashRoundings
    const valid = Array.isArray(entries) && entries.length <= MAX_CASH_ROUNDINGS
    check(valid, 'cashRoundings', `an array of at most ${MAX_CASH_ROUNDINGS} entries`)
    if (valid) for (const [index, entry] of entries.entries()) {
      const path = `cashRoundings[${index}]`
      check(object(entry), path, 'an object')
      if (!object(entry)) continue
      known(entry, ROUNDING_FIELDS, `${path}.`)
      check(typeof entry.paymentId === 'string' && entry.paymentId.length > 0, `${path}.paymentId`, 'a non-empty string')
      check(Number.isSafeInteger(entry.minor), `${path}.minor`, 'a safe integer')
    }
  }
  if (payload.note !== undefined) {
    check(typeof payload.note === 'string' && payload.note.length > 0 && payload.note.length <= ORDER_NOTE_MAX,
      'note', `a string of 1 to ${ORDER_NOTE_MAX} characters`)
  }
  if (version >= 12) {
    const taxIds = object(payload.customer) ? payload.customer.taxIds : undefined, firstKey = new Map<string, number>()
    for (const [field, entries, max, fields] of [['meta', payload.meta, ORDER_META_MAX, META_FIELDS],
      ['customer.taxIds', taxIds, ORDER_TAX_IDS_MAX, TAX_ID_FIELDS]] as const) {
      if (entries === undefined) continue
      const valid = Array.isArray(entries) && entries.length <= max
      check(valid, field, `an array of at most ${max} entries`)
      if (valid) for (const [index, entry] of entries.entries()) {
        const path = `${field}[${index}]`
        check(object(entry), path, 'an object')
        if (!object(entry)) continue
        known(entry, fields, `${path}.`)
        if (field === 'meta') {
          check(typeof entry.key === 'string' && entry.key.length > 0 && !entry.key.startsWith('_'), `${path}.key`, 'a non-empty string not starting with _')
          check(typeof entry.value === 'string', `${path}.value`, 'a string')
          if (typeof entry.key !== 'string') continue
          const first = firstKey.get(entry.key)
          if (first !== undefined && first >= 0) check(false, `${path}.key`, `no duplicate of payload.meta[${first}].key`)
          firstKey.set(entry.key, first === undefined ? index : -1)
        } else {
          for (const key of ['type', 'value']) check(typeof entry[key] === 'string' && entry[key].length > 0, `${path}.${key}`, 'a non-empty string')
          if (entry.country !== undefined) check(typeof entry.country === 'string' && /^[A-Za-z]{2}$/.test(entry.country), `${path}.country`, 'a two-letter country code')
        }
      }
    }
    for (const [index, line] of (Array.isArray(payload.lines) ? payload.lines : []).entries()) {
      if (line?.sku === undefined) continue
      check(typeof line.sku === 'string', `lines[${index}].sku`, 'a string')
      check(line.custom === undefined, `lines[${index}].sku`, 'no sku on a custom line')
    }
  }
  return [...errors, ...payloadStringErrors(payload, true)].slice(0, MAX_PAYLOAD_ERRORS)
}

// Reports ill-formed text (a lone surrogate) as well as NUL.
export function payloadNulErrors(payload: unknown): string[] {
  return payloadStringErrors(payload, false)
}

function payloadStringErrors(payload: unknown, bounds: boolean): string[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return []
  const value = payload as Record<string, unknown>
  const fields: [string, unknown, number][] = ['clientOrderId', 'createdAt', 'currency', 'registerId', 'cashierRef', 'locationId']
    .map(key => [key, value[key], 255])
  const customer = value.customer as Record<string, unknown> | null | undefined
  // Address text is cleaned by plan.ts, never refused (#902).
  fields.push(['customer.email', customer?.email, 254], ['customer.customerId', customer?.customerId, 0], ['sessionId', value.sessionId, 0],
    ['note', value.note, 0])
  for (const field of ['lines', 'payments']) {
    const items = value[field]
    if (!Array.isArray(items)) continue
    for (const [index, item] of items.entries()) {
      for (const key of field === 'lines' ? ['clientLineId', 'variantId', 'title'] : ['clientPaymentId', 'method', 'reference']) {
        fields.push([`${field}[${index}].${key}`, item?.[key], 255])
      }
      if (field === 'payments') fields.push([`payments[${index}].methodId`, item?.methodId, 64])
      if (field === 'lines') fields.push([`lines[${index}].sku`, item?.sku, ORDER_LINE_SKU_MAX])
      // Version 6 attributes: names and values are both bounded at 255 (ADR 0024).
      const attributes = field === 'lines' && typeof item?.attributes === 'object' && item.attributes !== null ? item.attributes : {}
      for (const [name, text] of Object.entries(attributes)) fields.push([`lines[${index}].attributes`, name, 255], [`lines[${index}].attributes.${name}`, text, 255])
    }
  }
  // Version 3 receipt strings: plan.ts stores them in tally_pos_totals, the receipt email reads them back. Discount ids,
  // labels and tax codes get no length cap: neither the till nor Medusa (tax_rate.code is unbounded text) has one.
  const display = value.display as Record<string, unknown> | null | undefined, lines = display?.lines, rates = value.taxByRate
  // display.currency and display.lines[].clientLineId keep 255 safely: each must equal a capped payload field (fiscal-figures.ts).
  fields.push(['display.currency', display?.currency, 255])
  for (const [index, line] of (Array.isArray(lines) ? lines : []).entries()) {
    fields.push([`display.lines[${index}].clientLineId`, line?.clientLineId, 255])
    for (const [at, item] of (Array.isArray(line?.discounts) ? line.discounts : []).entries()) {
      const path = `display.lines[${index}].discounts[${at}]`
      fields.push([`${path}.discountId`, item?.discountId, 0], [`${path}.label`, item?.label, 0])
    }
  }
  for (const [index, rate] of (Array.isArray(rates) ? rates : []).entries()) fields.push([`taxByRate[${index}].code`, rate?.code, 0])
  for (const [index, entry] of (Array.isArray(value.meta) ? value.meta : []).entries())
    fields.push([`meta[${index}].key`, entry?.key, ORDER_META_KEY_MAX], [`meta[${index}].value`, entry?.value, ORDER_NOTE_MAX])
  for (const [index, entry] of (Array.isArray(customer?.taxIds) ? customer.taxIds : []).entries()) {
    const path = `customer.taxIds[${index}]`
    fields.push([`${path}.type`, entry?.type, ORDER_TAX_ID_TYPE_MAX], [`${path}.value`, entry?.value, ORDER_TAX_ID_VALUE_MAX], [`${path}.country`, entry?.country, 2])
  }
  const errors: string[] = []
  for (const field of ['fees', 'shipping', 'lines']) {
    if (!Array.isArray(value[field])) continue
    for (const [index, item] of (value[field] as unknown[]).entries()) {
      const entry = item as Record<string, unknown> | null, custom = field === 'lines'
      const strings = (custom ? entry?.custom : entry) as Record<string, unknown> | null | undefined
      fields.push([`${field}[${index}]${custom ? '.custom' : ''}.taxStatus`, strings?.taxStatus, 0])
      for (const key of custom ? ['name', 'sku', 'taxClass'] : ['name', 'taxClass', field === 'fees' ? 'clientFeeId' : 'clientShippingId', ...(field === 'shipping' ? ['methodId'] : [])])
        fields.push([`${field}[${index}]${custom ? '.custom' : ''}.${key}`, strings?.[key], key === 'name' ? 255 : 64])
    }
  }
  for (const [path, text, max] of fields) {
    if (typeof text !== 'string') continue
    if (bounds && max && text.length > max) errors.push(`payload.${path}: expected at most ${max} characters`)
    if (text.includes('\0')) errors.push(`payload.${path}: expected no NUL character`)
    if (LONE_SURROGATE.test(text)) errors.push(`payload.${path}: expected well-formed text`)
  }
  return errors.slice(0, MAX_PAYLOAD_ERRORS)
}
