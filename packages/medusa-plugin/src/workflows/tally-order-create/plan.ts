import type { OrderAddress, OrderCreatePayload, CommandWarning } from '@tallyui/core' with { 'resolution-mode': 'import' }
import type { OrderCreatePayloadV3 } from './fiscal-figures'
import { cashRoundingError, cashRoundingIncrementMinor, cashRoundingMinor, exactTotalMinor } from './cash-rounding'
import { currencyDecimals, minorToMajor } from './money'
import type { OrderCreateCustomLine, OrderCreateFee, OrderCreateShipping } from './v5'

export type OrderRejectionCode =
  'unknown_variant' | 'invalid_quantity' | 'underpaid' | 'unsupported_currency' | 'tender_mismatch' | 'overpaid'
  | 'cash_rounding_invalid' | 'store_configuration'

export type Rejection = { code: OrderRejectionCode; message: string }

export type LocationAddress = {
  address_1?: string | null; address_2?: string | null; city?: string | null
  country_code: string; province?: string | null; postal_code?: string | null; phone?: string | null
}

/** Medusa data already fetched by the caller. */
export type PlanContext = {
  commandId: string
  region: { id: string; currency_code: string; country_codes: string[]; metadata?: Record<string, unknown> | null }
  salesChannelId: string
  location: { id: string; address: LocationAddress }
  variants: Record<string, { id: string }>
  customer: { id: string } | null
}

export type DraftOrderItemInput = {
  variant_id?: string; title?: string; variant_sku?: string; quantity: number; unit_price: string; is_tax_inclusive: boolean
  requires_shipping?: boolean; is_discountable?: boolean
  metadata: { tally_line_uuid?: string; tally_fee_uuid?: string; tally_sku?: string
    /** Version 6 recorded line fields, kept as sent (ADR 0024); none changes a price. */
    tally_regular_unit_price_minor?: number; tally_attributes?: Record<string, string>; tally_any_attributes?: string[] }
  /** Only on a discounted line: one adjustment of its discountMinor, net at v4, own-mode below v4. */
  // No code: createOrderWorkflow's promotion refresh deletes every adjustment whose code is not an applied promotion.
  adjustments?: Array<{ amount: string; description: 'POS discount'; is_tax_inclusive: boolean }>
}

export type OrderCreatePlan = {
  currencyCode: string
  decimals: number
  locationId: string
  /** The exact total in major units: the till's totalMinor less its signed cash roundings. */
  paymentAmount: string
  draftOrder: {
    status: 'draft'; is_draft_order: true
    region_id: string; sales_channel_id: string; currency_code: string
    email?: string
    customer_id?: string
    shipping_address: LocationAddress; billing_address: LocationAddress & { first_name?: string; last_name?: string; company?: string }
    no_notification: true
    metadata: Record<string, unknown>
    items: DraftOrderItemInput[]
    shipping_methods?: Array<{ name: string; amount: string; is_tax_inclusive: boolean
      metadata: { tally_shipping_uuid: string; tally_method_id?: string } }>
  }
}

// Medusa Admin's address fields are short; a longer field keeps billing in metadata (desk ruling 2026-12-04, #902).
const ADDRESS_FIELD_MAX = 255

function cleanAddress(address: OrderAddress): OrderAddress {
  return Object.fromEntries(Object.entries(address).map(([key, text]) => [key, text.replace(/\0/g, '').replace(/\p{Cs}/gu, '\uFFFD')]))
}

export function planOrderCreate(payload: OrderCreatePayload, ctx: PlanContext, orderCreateVersion = 1):
  { ok: true; plan: OrderCreatePlan } | { ok: false; rejection: Rejection } {
  const v3 = payload as OrderCreatePayloadV3
  const v5 = payload as OrderCreatePayload & { fees?: OrderCreateFee[]; shipping?: OrderCreateShipping[] }
  const fees = orderCreateVersion >= 5 ? v5.fees ?? [] : [], shipping = orderCreateVersion >= 5 ? v5.shipping ?? [] : []
  if (payload.lines.length === 0) {
    return { ok: false, rejection: { code: 'invalid_quantity', message: 'Invalid lines: must not be empty' } }
  }
  const fields: Array<[string, number, number]> = []
  payload.lines.forEach((line, i) => {
    fields.push([`lines[${i}].quantity`, line.quantity, 1], [`lines[${i}].unitPriceMinor`, line.unitPriceMinor, 0])
    if (line.discountMinor !== undefined) fields.push([`lines[${i}].discountMinor`, line.discountMinor, 1])
  })
  for (const [name, charges] of [['fees', fees], ['shipping', shipping]] as [string, readonly { amountMinor: number }[]][]) {
    charges.forEach((charge, i) => fields.push([`${name}[${i}].amountMinor`, charge.amountMinor, 0]))
  }
  for (const field of ['subtotalMinor', 'taxMinor', 'totalMinor'] as const) {
    fields.push([field, payload[field], 0])
  }
  payload.payments.forEach((payment, i) => {
    fields.push([`payments[${i}].amountMinor`, payment.amountMinor, 0])
    for (const field of ['tenderedMinor', 'changeMinor'] as const) {
      if (payment[field] !== undefined) fields.push([`payments[${i}].${field}`, payment[field], 0])
    }
  })
  for (const [field, value, minimum] of fields) {
    if (!Number.isSafeInteger(value) || value < minimum) {
      return { ok: false, rejection: { code: 'invalid_quantity', message: `Invalid ${field}` } }
    }
  }
  const over = payload.lines.findIndex(line => BigInt(line.discountMinor ?? 0) > BigInt(line.unitPriceMinor) * BigInt(line.quantity))
  if (over >= 0) return { ok: false, rejection: { code: 'invalid_quantity', message: `Invalid lines[${over}].discountMinor: exceeds the line amount` } }

  const currencyCode = payload.currency.toLowerCase()
  if (currencyCode !== ctx.region.currency_code.toLowerCase()) {
    return { ok: false, rejection: { code: 'unsupported_currency', message: `Currency ${payload.currency} differs from region currency` } }
  }
  let decimals: number
  try {
    decimals = currencyDecimals(currencyCode)
  } catch {
    return { ok: false, rejection: { code: 'unsupported_currency', message: `Unsupported currency ${payload.currency}` } }
  }
  const address = { ...ctx.location.address, country_code: ctx.location.address.country_code.toLowerCase() }
  if (!ctx.region.country_codes.some(country => country.toLowerCase() === address.country_code)) {
    return { ok: false, rejection: { code: 'unsupported_currency', message: `Location country ${address.country_code} is outside region` } }
  }

  const unknownIds = payload.lines.filter(line => !('custom' in line)).map(line => line.variantId)
    .filter(id => !Object.prototype.hasOwnProperty.call(ctx.variants, id))
  if (unknownIds.length > 0) {
    return { ok: false, rejection: { code: 'unknown_variant', message: `Unknown variants: ${unknownIds.join(', ')}` } }
  }
  for (const [i, { amountMinor, tenderedMinor, changeMinor }] of payload.payments.entries()) {
    if (tenderedMinor === undefined && (changeMinor ?? 0) > 0) {
      return { ok: false, rejection: { code: 'tender_mismatch', message: `Invalid payments[${i}].changeMinor: change without tenderedMinor` } }
    }
    if (tenderedMinor !== undefined && BigInt(tenderedMinor) - BigInt(changeMinor ?? 0) !== BigInt(amountMinor)) {
      return { ok: false, rejection: { code: 'tender_mismatch', message: `Invalid payments[${i}]: tenderedMinor less changeMinor differs from amountMinor` } }
    }
  }
  const paid = payload.payments.reduce((sum, payment) => sum + BigInt(payment.amountMinor), 0n)
  if (paid < BigInt(payload.totalMinor)) {
    return { ok: false, rejection: { code: 'underpaid', message: 'Payment amounts are less than totalMinor' } }
  }
  // Cash roundings (ADR-094) are in totalMinor, so the legs must sum to it as sent.
  if (paid > BigInt(payload.totalMinor)) {
    return { ok: false, rejection: { code: 'overpaid', message: 'Payment amounts exceed totalMinor' } }
  }
  const entries = payload.cashRoundings
  if (entries?.length) {
    const increment = cashRoundingIncrementMinor(ctx.region.metadata?.tally_cash_rounding_increment, decimals)
    const rejection = cashRoundingError(payload, increment)
    if (rejection !== null) return { ok: false, rejection }
  }

  const billing = orderCreateVersion >= 11 && payload.customer?.billing ? cleanAddress(payload.customer.billing) : undefined
  const country = billing?.country?.toLowerCase()
  const customerBilling = billing && country && ctx.region.country_codes.some(code => code.toLowerCase() === country)
    && Object.values(billing).every(text => text.length <= ADDRESS_FIELD_MAX) ? {
    country_code: country,
    ...(billing.firstName && { first_name: billing.firstName }), ...(billing.lastName && { last_name: billing.lastName }),
    ...(billing.company && { company: billing.company }), ...(billing.phone && { phone: billing.phone }),
    ...(billing.address1 && { address_1: billing.address1 }), ...(billing.address2 && { address_2: billing.address2 }),
    ...(billing.city && { city: billing.city }), ...(billing.state && { province: billing.state }),
    ...(billing.postcode && { postal_code: billing.postcode }),
  } : undefined
  return {
    ok: true,
    plan: {
      currencyCode,
      decimals,
      locationId: ctx.location.id,
      paymentAmount: minorToMajor(exactTotalMinor(payload), decimals),
      draftOrder: {
        status: 'draft',
        is_draft_order: true,
        region_id: ctx.region.id,
        sales_channel_id: ctx.salesChannelId,
        currency_code: currencyCode,
        ...(!ctx.customer && typeof payload.customer?.email === 'string' && payload.customer.email.length > 0
          ? { email: payload.customer.email } : {}),
        ...(ctx.customer ? { customer_id: ctx.customer.id } : {}),
        // Desk ruling 2026-12-04, row 81 S1 = a: shipping stays the store's because Medusa taxes by shipping address.
        shipping_address: { ...address },
        billing_address: customerBilling ?? { ...address },
        no_notification: true,
        metadata: {
          tally_client_id: payload.clientOrderId,
          ...(billing && !customerBilling ? { tally_customer_billing: billing } : {}),
          ...(orderCreateVersion >= 11 && payload.customer?.shipping ? { tally_customer_shipping: cleanAddress(payload.customer.shipping) } : {}),
          // Version 7: the sale's note, shown in Medusa Admin's order Metadata (ADR 0024).
          ...(payload.note !== undefined ? { tally_note: payload.note } : {}),
          tally_created_at: payload.createdAt,
          tally_command_id: ctx.commandId,
          tally_payments: payload.payments,
          ...(entries?.length ? { tally_cash_roundings: entries.map(({ paymentId, minor }) => ({ paymentId, minor })) } : {}),
          ...(payload.registerId !== undefined ? { tally_register_id: payload.registerId } : {}),
          ...(payload.cashierRef !== undefined ? { tally_cashier_ref: payload.cashierRef } : {}),
          ...(v3.sessionId !== undefined
            ? { tally_session_id: v3.sessionId } : {}),
          ...(v3.customer?.customerId !== undefined
            ? { tally_customer_id: v3.customer!.customerId } : {}),
          ...(ctx.customer && typeof payload.customer?.email === 'string' && payload.customer.email.length > 0
            ? { tally_customer_email: payload.customer.email } : {}),
          // Version 12 (ADR-092) informational fields, shown in Medusa Admin's order Metadata; never priced.
          ...(orderCreateVersion >= 12 && Array.isArray(payload.meta) && payload.meta.length
            ? { tally_order_meta: payload.meta.map(({ key, value }) => ({ key, value })) } : {}),
          ...(orderCreateVersion >= 12 && Array.isArray(payload.customer?.taxIds) && payload.customer.taxIds.length
            ? { tally_customer_tax_ids: payload.customer.taxIds.map(({ type, value, country }) => ({ type, value, ...(country !== undefined ? { country } : {}) })) } : {}),
          // The till's own settlement figures, as the fiscal record (ADR 0012). Written at create only;
          // resume.ts never rewrites this key. Version 3 adds the receipt's figures as sent (TallyUI ADR-065).
          tally_pos_totals: (() => {
            const { display, taxByRate } = v3
            return {
              v: display !== undefined && taxByRate !== undefined ? 2 : 1,
              ...(orderCreateVersion >= 4 ? { discountBasis: 'net' } : {}),
              currency: payload.currency,
              exponent: decimals,
              settlement: {
                subtotalMinor: payload.subtotalMinor,
                discountMinor: payload.discountMinor ?? 0,
                taxMinor: payload.taxMinor,
                totalMinor: payload.totalMinor,
                ...(entries?.length ? { cashRoundingMinor: cashRoundingMinor(payload) } : {}),
              },
              ...(fees.length || shipping.length ? { charges: structuredClone({ fees: v5.fees, shipping: v5.shipping }) } : {}),
              ...(display !== undefined && taxByRate !== undefined
                ? { display: structuredClone(display), taxByRate: structuredClone(taxByRate) } : {}),
            }
          })(),
        },
        items: [...payload.lines.map((line: OrderCreatePayload['lines'][number] & { custom?: OrderCreateCustomLine }) => ({
          ...(line.custom ? { title: line.custom.name, requires_shipping: false,
            ...(line.custom.sku !== undefined ? { variant_sku: line.custom.sku } : {}) } : { variant_id: line.variantId }),
          quantity: line.quantity,
          unit_price: minorToMajor(line.unitPriceMinor, decimals),
          // A line's own tax mode wins; absent means the order's (ADR-038 amendment).
          is_tax_inclusive: line.taxInclusive ?? payload.pricesIncludeTax,
          metadata: { tally_line_uuid: line.clientLineId,
            ...(line.regularUnitPriceMinor !== undefined ? { tally_regular_unit_price_minor: line.regularUnitPriceMinor } : {}),
            ...(line.attributes !== undefined ? { tally_attributes: { ...line.attributes } } : {}),
            ...(orderCreateVersion >= 12 && !line.custom && typeof line.sku === 'string' ? { tally_sku: line.sku } : {}),
            ...(line.anyAttributes !== undefined ? { tally_any_attributes: [...line.anyAttributes] } : {}) },
          // Version 4 discounts are net in every line mode; earlier versions use the item's mode (ADR-062).
          ...(line.discountMinor !== undefined ? { adjustments: [{ amount: minorToMajor(line.discountMinor, decimals),
            description: 'POS discount' as const, is_tax_inclusive: orderCreateVersion >= 4 ? false : line.taxInclusive ?? payload.pricesIncludeTax }] } : {}),
        })), ...fees.map(fee => ({
          title: fee.name, quantity: 1, unit_price: minorToMajor(fee.amountMinor, decimals),
          // A charge's own tax mode wins; absent means the order's (row 315).
          is_tax_inclusive: fee.amountIncludesTax ?? payload.pricesIncludeTax, requires_shipping: false, is_discountable: false,
          metadata: { tally_fee_uuid: fee.clientFeeId },
        }))],
        ...(shipping.length ? { shipping_methods: shipping.map(charge => ({
          name: charge.name, amount: minorToMajor(charge.amountMinor, decimals), is_tax_inclusive: charge.amountIncludesTax ?? payload.pricesIncludeTax,
          metadata: { tally_shipping_uuid: charge.clientShippingId,
            ...(charge.methodId !== undefined ? { tally_method_id: charge.methodId } : {}) },
        })) } : {}),
      },
    },
  }
}

/** Shipping group first, empty groups omitted, input order retained within each group. */
export function fulfillmentGroups<T extends { id: string; quantity: number; requires_shipping: boolean }>(
  items: T[]
): Array<Array<{ id: string; quantity: number }>> {
  return [true, false].map(requiresShipping => items
    .filter(item => item.requires_shipping === requiresShipping)
    .map(({ id, quantity }) => ({ id, quantity })))
    .filter(group => group.length > 0)
}

export function totalWarnings(expectedMinor: number, serverMinor: number): CommandWarning[] {
  return serverMinor === expectedMinor ? [] : [{ code: 'total_mismatch', expectedMinor, serverMinor }]
}

export function figuresWarnings(
  till: { subtotalMinor: number; taxMinor: number; discountMinor: number },
  server: { subtotalMinor: number; taxMinor: number; discountMinor?: number }
): CommandWarning[] {
  const fields = (['subtotalMinor', 'taxMinor', 'discountMinor'] as const).flatMap(field =>
    server[field] !== undefined && till[field] !== server[field]
      ? [{ field, tillMinor: till[field], serverMinor: server[field]! }] : [])
  return fields.length ? [{ code: 'figures_mismatch', fields }] : []
}

export function customerWarnings(tillCustomerId: string | undefined, orderCustomerId: string | null | undefined): CommandWarning[] {
  return tillCustomerId === undefined || orderCustomerId === tillCustomerId
    ? [] : [{ code: 'customer_ignored', customerId: tillCustomerId }]
}
